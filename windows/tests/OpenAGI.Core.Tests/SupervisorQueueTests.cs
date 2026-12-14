using System.Net;
using System.Text.Json.Nodes;
using OpenAGI.Core.Hub;
using OpenAGI.Core.Models;
using OpenAGI.Core.ViewModels;

namespace OpenAGI.Core.Tests;

public sealed class SupervisorQueueTests
{
    private const string History = "GET /conversations/supervisor/messages";
    private const string Queue = "/conversations/supervisor/queue";
    private static readonly HubConnection Paired = new(new Uri("https://hub.invalid"), "mock-token", HubAuthMode.PairedNode, "mobile:windows-test");

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task EditorHoldsAndRenewsBeforeSavingOrReleasing(bool save)
    {
        var path = "PATCH " + Queue + "/queue-123";
        var fake = new FakeHub().On(path, """{"queue":{"revision":2,"items":[{"requestId":"queue-123","state":"held","heldByMe":true,"text":"Old","revision":1}]}}""");
        using var hub = new HubClient(Paired, fake);
        var vm = new SupervisorChatViewModel(() => hub);
        var item = new SupervisorQueueItem("queue-123", "Old", "queued", 1, null, null, null, null);
        await using (var editor = await vm.OpenEditorAsync(item))
        {
            Assert.NotNull(editor);
            Assert.True(await editor.RenewAsync());
            fake.On(path, """{"queue":{"revision":3,"items":[]}}""");
            if (save) Assert.True(await editor.SaveAsync("Changed"));
        }
        var sent = fake.Requests.Select(r => JsonNode.Parse(r.Body!)!).ToList();
        Assert.Equal(3, sent.Count);
        Assert.All(sent.Take(2), msg => Assert.True(msg["hold"]!.GetValue<bool>()));
        Assert.All(sent, msg => Assert.Equal(1, msg["baseRevision"]!.GetValue<int>()));
        if (save) Assert.Equal("Changed", sent.Last()["text"]!.GetValue<string>());
        else Assert.False(sent.Last()["hold"]!.GetValue<bool>());
    }

    [Fact]
    public async Task OtherDevicesHoldCannotOpenOrReleaseAnEditor()
    {
        var fake = new FakeHub().On("PATCH " + Queue + "/queue-123",
            """{"queue":{"revision":2,"items":[{"requestId":"queue-123","state":"held","heldByMe":false,"revision":1}]}}""");
        using var hub = new HubClient(Paired, fake);
        var vm = new SupervisorChatViewModel(() => hub);
        Assert.Null(await vm.OpenEditorAsync(new("queue-123", "Old", "queued", 1, null, null, null, null)));
        Assert.Single(fake.Requests);
        Assert.NotNull(vm.QueueError);
    }

    [Fact]
    public async Task BusySupervisorSendsOnceToTheSharedQueueAndIgnoresOldSnapshots()
    {
        var fake = new FakeHub()
            .On(History, """{"inFlight":[{"requestId":"running-123","stage":"tool","tool":"search"}],"messages":[],"queue":{"revision":4,"items":[]}}""")
            .On("POST " + Queue, """{"queue":{"revision":5,"items":[{"requestId":"queue-123","state":"queued","text":"Follow up","revision":1}]}}""", HttpStatusCode.Accepted);
        using var hub = new HubClient(Paired, fake);
        var vm = new SupervisorChatViewModel(() => hub);
        await vm.RefreshAsync();
        Assert.True(vm.ShouldQueue);
        Assert.True(vm.CanStop);
        vm.Draft = "Follow up";
        vm.FocusedCardId = "card-123";
        await vm.SendAsync();

        Assert.Equal("", vm.Draft);
        Assert.Null(vm.FocusedCardId);
        Assert.Equal("Follow up", Assert.Single(vm.QueueItems).Text);
        var post = Assert.Single(fake.Requests, r => r.Method == HttpMethod.Post);
        Assert.Equal(Queue, post.PathAndQuery);
        Assert.Equal("mobile:windows-test", post.Headers["X-OpenAGI-Node-ID"]);
        var body = JsonNode.Parse(post.Body!)!;
        Assert.Equal("card-123", body["focusedCardId"]!.GetValue<string>());
        Assert.False(body["parallel"]!.GetValue<bool>());
        await vm.RefreshAsync();
        Assert.Single(vm.QueueItems);
    }

    [Fact]
    public async Task RetryingAnUncertainEnqueueReusesTheRequestIdAndPreservesTheDraftUntilAccepted()
    {
        var fake = new FakeHub()
            .On(History, """{"inFlight":[{"requestId":"running-123","stage":"model"}],"queue":{"revision":0,"items":[]}}""");
        fake.Routes["POST " + Queue] = _ => throw new HttpRequestException("fixture disconnect");
        using var hub = new HubClient(Paired, fake);
        var vm = new SupervisorChatViewModel(() => hub) { Draft = "Keep this" };
        await vm.RefreshAsync();
        await vm.SendAsync();
        Assert.Equal("Keep this", vm.Draft);
        Assert.NotNull(vm.QueueError);
        fake.On("POST " + Queue, """{"duplicate":true,"queue":{"revision":1,"items":[]}}""", HttpStatusCode.Accepted);
        await vm.SendAsync();
        Assert.Empty(vm.Draft);
        var requests = fake.Requests.Where(r => r.Method == HttpMethod.Post).Select(r => r.Body).ToArray();
        Assert.Equal(2, requests.Length);
        Assert.Equal(requests[0], requests[1]);
    }

    [Fact]
    public async Task ADisconnectedStreamReconnectsWithItsOriginalIdEvenIfTheHubIsBusy()
    {
        var fake = new FakeHub()
            .On(History, """{"queue":{"revision":0,"items":[]}}""")
            .On("POST /message", "event: delta\ndata: {\"text\":\"Partial\"}\n\n", contentType: "text/event-stream");
        using var hub = new HubClient(Paired, fake);
        var vm = new SupervisorChatViewModel(() => hub) { Draft = "Keep streaming" };
        await vm.RefreshAsync();
        await vm.SendAsync();
        Assert.Equal("Keep streaming", vm.Draft);
        Assert.Contains("disconnected", vm.Error);

        fake.On(History, """{"inFlight":[{"requestId":"running-123","stage":"model"}],"queue":{"revision":1,"items":[]}}""");
        fake.On("POST /message", "event: final\ndata: {\"reply\":\"Complete\"}\n\n", contentType: "text/event-stream");
        await vm.RefreshAsync();
        await vm.SendAsync();
        var posts = fake.Requests.Where(r => r.Method == HttpMethod.Post).ToArray();
        Assert.Equal(2, posts.Length);
        Assert.All(posts, r => Assert.Equal("/message", r.PathAndQuery));
        Assert.Equal(posts[0].Body, posts[1].Body);
        Assert.Empty(vm.Draft);
        Assert.Null(vm.Error);
    }

    [Fact]
    public async Task EditingUsesTheDisplayedRevisionAndRefreshesOnConflict()
    {
        var fake = new FakeHub()
            .On(History, """{"queue":{"revision":8,"items":[{"requestId":"queue-123","state":"queued","text":"Original","revision":2}]}}""")
            .On("PATCH " + Queue + "/queue-123", """{"error":"conflict","message":"Changed on another device."}""", HttpStatusCode.Conflict);
        using var hub = new HubClient(Paired, fake);
        var vm = new SupervisorChatViewModel(() => hub);
        await vm.RefreshAsync();
        var stale = Assert.Single(vm.QueueItems);
        fake.On(History, """{"queue":{"revision":9,"items":[{"requestId":"queue-123","state":"queued","text":"Other edit","revision":3}]}}""");

        Assert.False(await vm.UpdateQueueAsync(stale, SupervisorQueueAction.Edit, "My edit"));
        Assert.Equal("Changed on another device.", vm.QueueError);
        Assert.Equal("Other edit", Assert.Single(vm.QueueItems).Text);
        var patch = Assert.Single(fake.Requests, r => r.Method == HttpMethod.Patch);
        Assert.Equal(2, JsonNode.Parse(patch.Body!)!["baseRevision"]!.GetValue<int>());

        fake.On("DELETE " + Queue + "/queue-123?baseRevision=3", """{"queue":{"revision":10,"items":[]}}""");
        Assert.True(await vm.UpdateQueueAsync(vm.QueueItems.Single(), SupervisorQueueAction.Remove));
        Assert.Empty(vm.QueueItems);
    }

    [Fact]
    public async Task StopShowsWhenACrossDeviceToolIsStillRunning()
    {
        var fake = new FakeHub()
            .On(History, """{"inFlight":[{"requestId":"running-123","stage":"tool","tool":"search"}]}""")
            .On("POST /conversations/supervisor/interrupt", """{"status":"stopping","tool":"search"}""");
        using var hub = new HubClient(Paired, fake);
        var vm = new SupervisorChatViewModel(() => hub);
        await vm.RefreshAsync();
        await vm.StopAsync();
        Assert.Equal("Stopping after search finishes.", vm.QueueNotice);
        var post = Assert.Single(fake.Requests, r => r.Method == HttpMethod.Post);
        Assert.Contains("running-123", post.Body);
    }
}
