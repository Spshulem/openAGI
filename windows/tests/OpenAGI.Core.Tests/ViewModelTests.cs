using OpenAGI.Core.Hub;
using OpenAGI.Core.Models;
using OpenAGI.Core.ViewModels;

namespace OpenAGI.Core.Tests;

public class ViewModelTests
{
    private static readonly HubConnection Owner = new(new Uri("http://127.0.0.1:43210"), "t", HubAuthMode.LocalOwner);

    [Fact]
    public void ModelCatalogMatchesMacDefaults()
    {
        Assert.Equal(["gpt-6.3-astra", "gpt-6.2-sol", "claude-opus-5-6", "claude-sonnet-5-5", "claude-opus-5-5"], ModelCatalog.Curated.Select(m => m.Id));
        Assert.Equal("medium", ModelCatalog.DefaultEffort);
        Assert.Equal("xhigh", ModelCatalog.NormalizeEffort("Extra High"));
        Assert.Equal("medium", ModelCatalog.NormalizeEffort("normal"));
        Assert.Null(ModelCatalog.NormalizeEffort("max"));
        Assert.Equal("Claude Opus 5.5", ModelCatalog.DisplayName("claude-opus-5-5"));
        Assert.Equal("custom-x", ModelCatalog.DisplayName("custom-x"));
    }

    [Fact]
    public void NeedsYouMergesCardsAndUncoveredQuestions()
    {
        var card = new DecisionCard("c1", "Merge?", "CI green", null, "Merge it", "PR", "openAGI", "paseo:a", "q1", null, null, null, null, true, false, false,
            [new CardAction("merge", "Merge", null, false, true, false), new CardAction("dismiss", "Close", null, true, false, false)], []);
        var state = new FleetState(null, true, true, [], [card],
            [new FleetQuestion("q1", "dup", null, ["a"], null, [], null, true, false, null, null),
             new FleetQuestion("q2", "Which DB?", null, ["Postgres", "SQLite"], "paseo:b", [], null, true, true, null, null),
             new FleetQuestion("q3", "closed", null, ["x"], null, [], null, false, false, null, null)], null);
        var items = NeedsYouViewModel.Build(state);
        Assert.Equal(["c1", "q:q2"], items.Select(i => i.Id));
        Assert.True(items[0].Choices[1].NeedsConfirmation);
        Assert.Contains("Recommended: Merge it", items[0].Detail);
        Assert.Equal("#openAGI", items[0].ProjectLabel);
        Assert.Equal("#general", items[1].ProjectLabel);
    }

    [Fact]
    public async Task DestructiveChoiceIsNotSentWithoutConfirmation()
    {
        var fake = new FakeHub().On("POST /fleet/api/cards/c1/act", "{}");
        var hub = new HubClient(Owner, fake);
        var vm = new NeedsYouViewModel(() => hub) { Confirm = (_, _) => Task.FromResult(false) };
        var card = new DecisionCard("c1", "Close?", null, null, null, "x", null, null, null, null, null, null, null, true, false, false,
            [new CardAction("dismiss", "Close", null, true, false, false)], []);
        vm.Apply(new FleetState(null, true, true, [], [card], [], null));
        Assert.False(await vm.ChooseAsync(vm.Items[0], vm.Items[0].Choices[0]));
        Assert.False(await vm.DismissAsync(vm.Items[0]));
        Assert.Empty(fake.Requests);
        vm.Confirm = (_, _) => Task.FromResult(true);
        Assert.True(await vm.ChooseAsync(vm.Items[0], vm.Items[0].Choices[0]));
        Assert.Contains("\"confirmed\":true", fake.Requests.Single().Body);
        Assert.Empty(vm.Items);
    }

    [Fact]
    public async Task SupervisorChatStreamsAndReloadsHistory()
    {
        var fake = new FakeHub()
            .On("POST /message", "event: delta\ndata: {\"text\":\"Hi\"}\n\nevent: final\ndata: {\"reply\":\"Hi\"}\n\n", contentType: "text/event-stream")
            .On("GET /conversations/supervisor/messages?limit=50", """{"messages":[{"id":"1","role":"user","text":"hello"},{"id":"2","role":"assistant","text":"Hi"}]}""");
        var hub = new HubClient(Owner, fake);
        var vm = new SupervisorChatViewModel(() => hub) { Draft = "hello" };
        Assert.True(vm.CanSend);
        await vm.SendAsync();
        Assert.Equal("", vm.Draft);
        Assert.Equal(["hello", "Hi"], vm.Messages.Select(m => m.Text));
        Assert.Equal("Supervisor", vm.Messages[1].Author);
        Assert.False(vm.IsSending);
        Assert.Null(vm.Error);
    }

    [Fact]
    public async Task SupervisorChatRestoresDraftOnFailure()
    {
        var fake = new FakeHub().On("POST /message", "{\"error\":\"agent-host-disabled\"}", System.Net.HttpStatusCode.ServiceUnavailable);
        var hub = new HubClient(Owner, fake);
        var vm = new SupervisorChatViewModel(() => hub) { Draft = "hello" };
        await vm.SendAsync();
        Assert.Equal("hello", vm.Draft);
        Assert.Contains("No model is set up", vm.Error);
    }

    [Fact]
    public async Task MainViewModelPairsPersistsAndLoadsPanes()
    {
        var fake = new FakeHub()
            .On("GET /health", "{\"ok\":true}")
            .On("GET /conversations/supervisor/messages?limit=50", """{"messages":[{"id":"1","role":"assistant","text":"Welcome"}]}""")
            .On("GET /fleet/api/state", """{"snapshot":{"threads":[{"key":"paseo:a","title":"Agent A","project":"openAGI","state":"running"}]},"cards":[{"id":"c","headline":"Decide"}]}""")
            .On("GET /fleet/api/hierarchy?limit=60", """{"projects":[]}""")
            .On("GET /settings/models", """{"preference":"openai","active":{"provider":"openai","model":"gpt-6.2-sol"}}""");
        var store = new InMemoryConnectionStore();
        HubConnection? paired = null;
        await using var vm = new MainViewModel(store, c => new HubClient(c, fake),
            (link, name) => Task.FromResult(paired = new HubConnection(link.ServerUrl, "tok", HubAuthMode.PairedNode, "mobile:windows-1", name)));
        vm.PairingInput = "openagi://pair?url=http%3A%2F%2Fhub%3A43210&code=654321";
        await vm.PairCommand.ExecuteAsync();
        Assert.NotNull(paired);
        Assert.Same(paired, store.Load());
        Assert.Equal(ConnectionStatus.Connected, vm.Status);
        Assert.Equal("Welcome", vm.Supervisor.Messages.Single().Text);
        Assert.Single(vm.NeedsYou.Items);
        Assert.Contains(vm.Workspaces.Rows, r => r.IsSession && r.Title == "Agent A");
        Assert.Equal("GPT-6.2 Sol", vm.Models.ActiveLabel);
        await vm.ForgetAsync();
        Assert.Null(store.Load());
        Assert.True(vm.NeedsSetup);
    }

    [Fact]
    public async Task UnauthorizedHubAsksToPairAgain()
    {
        var fake = new FakeHub().On("GET /health", "{\"error\":\"unauthorized\"}", System.Net.HttpStatusCode.Unauthorized);
        var store = new InMemoryConnectionStore();
        store.Save(new HubConnection(new Uri("http://hub:43210"), "old", HubAuthMode.PairedNode, "mobile:x"));
        await using var vm = new MainViewModel(store, c => new HubClient(c, fake));
        await vm.StartAsync();
        Assert.Equal(ConnectionStatus.Unauthorized, vm.Status);
        Assert.True(vm.NeedsSetup);
    }

    [Fact]
    public async Task LocalFirstRunWaitsForSetupAndReReadsOwnerToken()
    {
        var fake = new FakeHub().On("GET /health", """{"ok":true,"firstRun":true}""");
        HubConnection? local = null;
        await using var vm = new MainViewModel(new InMemoryConnectionStore(), c => new HubClient(c, fake), local: () => local);
        Assert.False(await vm.StartAsync());
        Assert.Equal(ConnectionStatus.SetupRequired, vm.Status);
        Assert.True(vm.NeedsSetup);
        Assert.All(fake.Requests, r =>
        {
            Assert.Equal("/health", r.PathAndQuery);
            Assert.False(r.Headers.ContainsKey("Authorization"));
        });

        fake.On("GET /health", """{"ok":true,"firstRun":false}""")
            .On("GET /fleet/api/state", "{}")
            .On("GET /conversations/supervisor/messages", """{"messages":[{"id":"one","role":"assistant","text":"Welcome"}]}""");
        local = Owner with { Token = "fixture-new-owner" };
        await vm.ConnectLocalCommand.ExecuteAsync();
        Assert.Equal(ConnectionStatus.Connected, vm.Status);
        Assert.False(vm.NeedsSetup);
        Assert.Equal("Welcome", Assert.Single(vm.Supervisor.Messages).Text);
        Assert.Equal("Bearer fixture-new-owner", fake.Requests.First(r => r.PathAndQuery == "/fleet/api/state").Headers["Authorization"]);
    }

    [Fact]
    public async Task PublicHealthDoesNotMakeAnExpiredPairedCredentialConnected()
    {
        var fake = new FakeHub()
            .On("GET /health", """{"ok":true}""")
            .On("GET /fleet/api/state", """{"error":"unauthorized"}""", System.Net.HttpStatusCode.Unauthorized);
        var store = new InMemoryConnectionStore();
        await using var vm = new MainViewModel(store, c => new HubClient(c, fake),
            (link, _) => Task.FromResult(new HubConnection(link.ServerUrl, "expired", HubAuthMode.PairedNode)));
        vm.PairingInput = "openagi://pair?url=https%3A%2F%2Fhub.invalid&code=654321";
        await vm.PairCommand.ExecuteAsync();
        Assert.Equal(ConnectionStatus.Unauthorized, vm.Status);
        Assert.True(vm.NeedsSetup);
        Assert.Null(store.Load());
    }

    [Theory]
    [InlineData("fleet", "{}", true, false)]
    [InlineData("outreach", "{\"kind\":\"fleet-question\"}", true, false)]
    [InlineData("outreach", "{\"kind\":\"email\"}", false, false)]
    [InlineData("conversation.updated", "{}", false, true)]
    [InlineData("cron", "{}", false, false)]
    public void ClassifiesHubEvents(string name, string data, bool fleet, bool supervisor) =>
        Assert.Equal((fleet, supervisor), MainViewModel.ClassifyEvent(name, data));

    [Fact]
    public void AgentChatSettingsDirtyTracking()
    {
        var vm = new AgentChatViewModel(() => null);
        vm.ApplySettings(new SessionSettings("gpt-6.2-sol", null, [], [], "fp"));
        Assert.Equal("medium", vm.SelectedEffort);
        Assert.Equal(ModelCatalog.Curated.Select(m => m.Id), vm.ModelOptions);
        Assert.Contains("claude-opus-5-5", vm.ModelOptions);
        Assert.Contains("claude-opus-5-6", vm.ModelOptions);
        Assert.True(vm.SettingsAvailable);
        vm.SelectedModel = "claude-opus-5-6";
        Assert.True(vm.SettingsDirty);
    }
}
