using System.Collections.Concurrent;
using System.Net;
using System.Text;
using System.Text.Json.Nodes;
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

    [Fact]
    public async Task NeedsYouReplacesItemWhenCardMetadataChanges()
    {
        var fake = new FakeHub().On("POST /fleet/api/cards/c1/act", "{}");
        using var hub = new HubClient(Owner, fake);
        var vm = new NeedsYouViewModel(() => hub);
        var action = new CardAction("merge", "Merge", null, false, true, false);
        var initial = new DecisionCard("c1", "Merge?", "CI green", null, "Merge it", "PR", "openAGI", "paseo:a", "q1", "PR #1", null, null, "r1", true, false, false, [action], []);
        vm.Apply(new FleetState(null, true, true, [], [initial], [], null));
        Assert.Equal("r1", Assert.Single(vm.Items).Card!.Revision);

        var revised = initial with { Revision = "r2" };
        vm.Apply(new FleetState(null, true, true, [], [revised], [], null));
        Assert.Equal("r2", Assert.Single(vm.Items).Card!.Revision);

        var questionChanged = revised with { QuestionId = "q2", PrRef = "PR #2" };
        vm.Apply(new FleetState(null, true, true, [], [questionChanged], [], null));
        Assert.Equal("q2", Assert.Single(vm.Items).Card!.QuestionId);
        Assert.Equal("PR #2", Assert.Single(vm.Items).Card!.PrRef);

        Assert.True(await vm.ChooseAsync(vm.Items[0], vm.Items[0].Choices[0]));
        var body = JsonNode.Parse(Assert.Single(fake.Requests).Body!)!;
        Assert.Equal("r2", body["expected"]!["revision"]!.GetValue<string>());
    }

    [Fact]
    public async Task EventDrivenRefreshesDispatchMutationsOntoUiContext()
    {
        var fake = new FakeHub()
            .On("GET /health", """{"ok":true}""")
            .On("GET /conversations/supervisor/messages", """{"messages":[{"id":"1","role":"assistant","text":"Initial"}]}""")
            .On("GET /fleet/api/state", """{"snapshot":{"threads":[{"key":"paseo:a","title":"Agent A","project":"openAGI","state":"running"}]},"cards":[{"id":"c1","headline":"Initial decision"}]}""")
            .On("GET /fleet/api/hierarchy", """{"projects":[]}""")
            .On("GET /settings/models", """{"preference":"openai","active":{"provider":"openai","model":"gpt-6.2-sol"}}""");
        var events = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var handler = new EventsHandler(fake, events);
        using var ui = new SingleThreadSyncContext();
        var recording = 0;
        var notificationThreads = new ConcurrentBag<int>();
        var networkThreads = new ConcurrentBag<int>();
        var fleetUpdated = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var workspacesUpdated = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var supervisorUpdated = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        await ui.RunAsync(async () =>
        {
            await using var vm = new MainViewModel(new InMemoryConnectionStore(), c => new HubClient(c, handler));
            vm.PropertyChanged += (_, _) => { if (Volatile.Read(ref recording) == 1) notificationThreads.Add(Environment.CurrentManagedThreadId); };
            vm.NeedsYou.PropertyChanged += (_, _) => { if (Volatile.Read(ref recording) == 1) notificationThreads.Add(Environment.CurrentManagedThreadId); };
            vm.NeedsYou.Items.CollectionChanged += (_, _) =>
            {
                if (Volatile.Read(ref recording) != 1) return;
                notificationThreads.Add(Environment.CurrentManagedThreadId);
                if (vm.NeedsYou.Items.Any(i => i.Headline == "Updated decision")) fleetUpdated.TrySetResult();
            };
            vm.Workspaces.Rows.CollectionChanged += (_, _) =>
            {
                if (Volatile.Read(ref recording) != 1) return;
                notificationThreads.Add(Environment.CurrentManagedThreadId);
                if (vm.Workspaces.Rows.Any(r => r.IsSession && r.Title == "Agent B")) workspacesUpdated.TrySetResult();
            };
            vm.Supervisor.PropertyChanged += (_, _) => { if (Volatile.Read(ref recording) == 1) notificationThreads.Add(Environment.CurrentManagedThreadId); };
            vm.Supervisor.Messages.CollectionChanged += (_, _) =>
            {
                if (Volatile.Read(ref recording) != 1) return;
                notificationThreads.Add(Environment.CurrentManagedThreadId);
                if (vm.Supervisor.Messages.Any(m => m.Text == "Updated reply")) supervisorUpdated.TrySetResult();
            };

            await vm.UseConnectionAsync(Owner, persist: false);
            Assert.Equal(ConnectionStatus.Connected, vm.Status);

            fake.Routes["GET /fleet/api/state"] = _ =>
            {
                if (Volatile.Read(ref recording) == 1) networkThreads.Add(Environment.CurrentManagedThreadId);
                return (HttpStatusCode.OK, """{"snapshot":{"threads":[{"key":"paseo:a","title":"Agent A","project":"openAGI","state":"running"},{"key":"paseo:b","title":"Agent B","project":"openAGI","state":"running"}]},"cards":[{"id":"c1","headline":"Updated decision"}]}""", "application/json");
            };
            fake.Routes["GET /conversations/supervisor/messages"] = _ =>
            {
                if (Volatile.Read(ref recording) == 1) networkThreads.Add(Environment.CurrentManagedThreadId);
                return (HttpStatusCode.OK, """{"messages":[{"id":"1","role":"assistant","text":"Initial"},{"id":"2","role":"assistant","text":"Updated reply"}]}""", "application/json");
            };

            Volatile.Write(ref recording, 1);
            events.SetResult("event: fleet\ndata: {}\n\nevent: conversation.updated\ndata: {}\n\n");
            await Task.WhenAll(fleetUpdated.Task, workspacesUpdated.Task, supervisorUpdated.Task).WaitAsync(TimeSpan.FromSeconds(5));
            Volatile.Write(ref recording, 0);
        });

        Assert.NotEmpty(networkThreads);
        Assert.DoesNotContain(ui.ThreadId, networkThreads);
        Assert.NotEmpty(notificationThreads);
        Assert.All(notificationThreads, id => Assert.Equal(ui.ThreadId, id));
    }

    [Fact]
    public async Task RefreshUsesInjectedUiDispatchAndSkipsWhenQueueIsShutDown()
    {
        var fake = new FakeHub()
            .On("GET /health", """{"ok":true}""")
            .On("GET /fleet/api/state", """{"cards":[{"id":"c1","headline":"Dispatched"}]}""")
            .On("GET /fleet/api/hierarchy", """{"projects":[]}""")
            .On("GET /conversations/supervisor/messages", """{"messages":[]}""")
            .On("GET /settings/models", """{"preference":"openai","active":{"provider":"openai","model":"gpt-6.2-sol"}}""");
        using var ui = new SingleThreadSyncContext();
        var dispatched = 0;

        await using var vm = await Task.Run(() => new MainViewModel(new InMemoryConnectionStore(), c => new HubClient(c, fake)));
        vm.UiDispatch = action =>
        {
            Interlocked.Increment(ref dispatched);
            ui.Post(_ => action(), null);
            return true;
        };
        await vm.UseConnectionAsync(Owner, persist: false);
        Assert.True(Volatile.Read(ref dispatched) > 0);
        Assert.Equal("Dispatched", Assert.Single(vm.NeedsYou.Items).Headline);

        fake.On("GET /fleet/api/state", """{"cards":[{"id":"c2","headline":"Dropped"}]}""");
        vm.UiDispatch = _ => false;
        await vm.RefreshFleetAsync().WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal("c1", Assert.Single(vm.NeedsYou.Items).Id);
    }

    private sealed class EventsHandler(FakeHub inner, TaskCompletionSource<string> events) : DelegatingHandler(inner)
    {
        private int _served;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (request.RequestUri!.AbsolutePath == "/events")
            {
                if (Interlocked.Exchange(ref _served, 1) == 0)
                {
                    var body = await events.Task.WaitAsync(ct);
                    return new HttpResponseMessage(HttpStatusCode.OK)
                    {
                        Content = new StringContent(body, Encoding.UTF8, "text/event-stream")
                    };
                }
                await Task.Delay(Timeout.Infinite, ct);
            }
            return await base.SendAsync(request, ct);
        }
    }

    private sealed class SingleThreadSyncContext : SynchronizationContext, IDisposable
    {
        private readonly BlockingCollection<(SendOrPostCallback Callback, object? State)> _queue = new();
        private readonly Thread _thread;

        public int ThreadId => _thread.ManagedThreadId;

        public SingleThreadSyncContext()
        {
            _thread = new Thread(() =>
            {
                SetSynchronizationContext(this);
                foreach (var (callback, state) in _queue.GetConsumingEnumerable())
                    callback(state);
            })
            { IsBackground = true, Name = "openagi-test-ui" };
            _thread.Start();
        }

        public override void Post(SendOrPostCallback d, object? state)
        {
            try { _queue.Add((d, state)); }
            catch (InvalidOperationException) { }
            catch (ObjectDisposedException) { }
        }

        public Task RunAsync(Func<Task> work)
        {
            var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            Post(async _ =>
            {
                try { await work(); tcs.TrySetResult(); }
                catch (Exception e) { tcs.TrySetException(e); }
            }, null);
            return tcs.Task;
        }

        public void Dispose()
        {
            _queue.CompleteAdding();
            _thread.Join(TimeSpan.FromSeconds(5));
            _queue.Dispose();
        }
    }
}
