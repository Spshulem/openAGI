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
