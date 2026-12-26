using OpenAGI.Core.Hub;
using OpenAGI.Core.Models;

namespace OpenAGI.Core.ViewModels;

public enum ConnectionStatus { Disconnected, Connecting, Connected, Unreachable, Unauthorized, SetupRequired }

/// Root view model: owns the Hub connection and the four panes
/// (Workspaces sidebar, #general, #needs-you, agent chat) plus the model picker.
public sealed class MainViewModel : ObservableObject, IAsyncDisposable
{
    private readonly IConnectionStore _store;
    private readonly Func<HubConnection, IHubClient> _clientFactory;
    private readonly Func<PairingLink, string, Task<HubConnection>> _pair;
    private readonly Func<HubConnection?> _local;
    private readonly SynchronizationContext? _uiContext;
    private Func<Action, bool>? _uiDispatch;
    private IHubClient? _client;
    private ConnectionStatus _status;
    private string? _statusDetail;
    private string _pairingInput = "";
    private string _pairingServer = "";
    private string _pairingCode = "";
    private string? _pairingError;
    private CancellationTokenSource? _loopCts;
    private IReadOnlyList<HierarchyProject> _hierarchy = [];
    private long _hierarchyAtTicks = DateTimeOffset.MinValue.Ticks;
    private IHubClient? _refreshing;

    public MainViewModel(IConnectionStore store,
        Func<HubConnection, IHubClient>? clientFactory = null,
        Func<PairingLink, string, Task<HubConnection>>? pair = null, Func<HubConnection?>? local = null)
    {
        _store = store;
        _clientFactory = clientFactory ?? (c => new HubClient(c));
        _pair = pair ?? ((link, name) => HubClient.PairAsync(link, name));
        _local = local ?? (() => HubConnection.Local());
        _uiContext = SynchronizationContext.Current;
        Supervisor = new SupervisorChatViewModel(() => ReadyClient, RunOnUiAsync);
        NeedsYou = new NeedsYouViewModel(() => ReadyClient);
        Workspaces = new WorkspacesViewModel();
        AgentChat = new AgentChatViewModel(() => ReadyClient);
        Models = new ModelPickerViewModel(() => ReadyClient);
        ConnectLocalCommand = new AsyncCommand(() => ConnectLocalAsync(clearSaved: true));
        PairCommand = new AsyncCommand(PairAsync);
        RefreshCommand = new AsyncCommand(() => RefreshAllAsync());
        StartSessionCommand = new AsyncCommand(StartSessionAsync, () => IsConnected);
    }

    public SupervisorChatViewModel Supervisor { get; }
    public NeedsYouViewModel NeedsYou { get; }
    public WorkspacesViewModel Workspaces { get; }
    public AgentChatViewModel AgentChat { get; }
    public ModelPickerViewModel Models { get; }
    public AsyncCommand ConnectLocalCommand { get; }
    public AsyncCommand PairCommand { get; }
    public AsyncCommand RefreshCommand { get; }
    public AsyncCommand StartSessionCommand { get; }

    /// Optional UI dispatcher callback returning false if the UI queue is shut down.
    /// Falls back to the SynchronizationContext captured at construction, or inline when headless.
    public Func<Action, bool>? UiDispatch
    {
        get => Volatile.Read(ref _uiDispatch);
        set => Volatile.Write(ref _uiDispatch, value);
    }

    private Task RunOnUiAsync(Action action) => UiThread.RunAsync(_uiContext, UiDispatch, action);

    public IHubClient? Client => _client;
    private IHubClient? ReadyClient => Status is ConnectionStatus.Connected or ConnectionStatus.Unreachable ? _client : null;
    public ConnectionStatus Status { get => _status; private set { if (Set(ref _status, value)) { OnPropertyChanged(nameof(IsConnected)); OnPropertyChanged(nameof(NeedsSetup)); StartSessionCommand.RaiseCanExecuteChanged(); Supervisor.NotifyClientChanged(); } } }
    public string? StatusDetail { get => _statusDetail; private set => Set(ref _statusDetail, value); }
    public bool IsConnected => Status == ConnectionStatus.Connected || Status == ConnectionStatus.Unreachable;
    public bool NeedsSetup => _client is null || Status is ConnectionStatus.Unauthorized or ConnectionStatus.SetupRequired;
    public string HubLabel => _client?.Connection is { } c ? (c.Mode == HubAuthMode.LocalOwner ? "This PC" : c.BaseUrl.Host) : "Not connected";

    /// Paste target: an `openagi://pair?...` link.
    public string PairingInput { get => _pairingInput; set => Set(ref _pairingInput, value); }
    /// Or type the Hub address + 6-digit code shown by "Connect a phone".
    public string PairingServer { get => _pairingServer; set => Set(ref _pairingServer, value); }
    public string PairingCode { get => _pairingCode; set => Set(ref _pairingCode, value); }
    public string? PairingError { get => _pairingError; private set => Set(ref _pairingError, value); }
    public string DeviceName { get; set; } = Environment.MachineName is { Length: > 0 } m ? $"{m} (Windows)" : "Windows PC";

    // New agent session (model + effort, default gpt-6.2-sol / medium like the Mac sheet).
    private string _newSessionPrompt = "";
    public string NewSessionPrompt { get => _newSessionPrompt; set => Set(ref _newSessionPrompt, value); }
    public string? LastStartedThreadKey { get; private set; }

    /// Reuse a paired credential, otherwise inspect the loopback runtime.
    public async Task<bool> StartAsync()
    {
        if (_store.Load() is { } saved) await UseConnectionAsync(saved, persist: false);
        else await ConnectLocalAsync(clearSaved: false);
        return IsConnected;
    }

    private async Task ConnectLocalAsync(bool clearSaved)
    {
        if (Status == ConnectionStatus.Connecting) return;
        var previous = Status;
        PairingError = null;
        Status = ConnectionStatus.Connecting;
        var local = _local() ?? new HubConnection(HubConnection.LocalBaseUrl, "", HubAuthMode.LocalOwner);
        var probe = _clientFactory(local);
        HubHealth health;
        try { health = await probe.GetHealthAsync(); }
        catch (HubException)
        {
            PairingError = "The local runtime isn't responding. Download the Windows runtime ZIP, extract it, run Start-OpenAGI.cmd, then try again.";
            Status = previous;
            return;
        }
        finally { (probe as IDisposable)?.Dispose(); }
        if (!health.Ok)
        {
            PairingError = "No OpenAGI runtime answered at http://127.0.0.1:43210.";
            Status = previous;
            return;
        }
        await UseConnectionAsync(local, persist: false);
        if (clearSaved && Status == ConnectionStatus.Connected)
        {
            try { _store.Clear(); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                PairingError = "This PC is connected, but Windows could not remove the saved Hub connection.";
            }
        }
    }

    public PairingLink? ResolvePairing()
    {
        if (PairingLink.TryParse(PairingInput) is { } link) return link;
        if (PairingLink.NormalizeServer(PairingServer) is { } server && PairingLink.IsValidCode(PairingCode.Trim()))
            return new PairingLink(server, PairingCode.Trim());
        return null;
    }

    private async Task PairAsync()
    {
        var link = ResolvePairing();
        if (link is null)
        {
            PairingError = "Paste the openagi://pair link, or enter the Hub address and the 6-digit code from \"Connect a phone\".";
            return;
        }
        if (Status == ConnectionStatus.Connecting) return;
        PairingError = null;
        var previous = Status;
        Status = ConnectionStatus.Connecting;
        try
        {
            var conn = await _pair(link, DeviceName);
            await UseConnectionAsync(conn, persist: true);
            if (Status == ConnectionStatus.Connected) PairingInput = PairingCode = "";
            else PairingError = Status == ConnectionStatus.Unauthorized
                ? "This PC isn't authorized on that Hub. Generate a new pairing code."
                : StatusDetail ?? "Pairing did not establish a connection. Try again.";
        }
        catch (HubException e)
        {
            PairingError = e.Status switch
            {
                System.Net.HttpStatusCode.Unauthorized => "That code is invalid or expired. Generate a new one in OpenAGI.",
                System.Net.HttpStatusCode.TooManyRequests => "Too many incorrect codes. Wait 15 minutes and generate a new one.",
                _ => e.Message,
            };
            Status = previous;
        }
    }

    public async Task UseConnectionAsync(HubConnection connection, bool persist)
    {
        await DisconnectAsync();
        _client = _clientFactory(connection);
        OnPropertyChanged(nameof(Client));
        OnPropertyChanged(nameof(HubLabel));
        Status = ConnectionStatus.Connecting;
        await RefreshAllAsync(force: true);
        if (persist && Status == ConnectionStatus.Connected)
        {
            try { _store.Save(connection); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.Security.Cryptography.CryptographicException)
            {
                PairingError = "This PC is connected, but Windows could not save the connection. Pair again after restarting the app.";
            }
        }
        if (Status != ConnectionStatus.SetupRequired) StartLoop();
    }

    private async Task DisconnectAsync()
    {
        await StopLoopAsync();
        var previous = _client;
        _client = null;
        Supervisor.Reset();
        AgentChat.Reset();
        NeedsYou.Items.Clear();
        NeedsYou.Error = null;
        Workspaces.Rows.Clear();
        _hierarchy = [];
        Volatile.Write(ref _hierarchyAtTicks, DateTimeOffset.MinValue.Ticks);
        (previous as IDisposable)?.Dispose();
    }

    public async Task ForgetAsync()
    {
        try { _store.Clear(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            PairingError = "Windows couldn't remove the saved connection.";
            return;
        }
        await DisconnectAsync();
        Status = ConnectionStatus.Disconnected;
        StatusDetail = null;
        PairingError = null;
        OnPropertyChanged(nameof(Client));
        OnPropertyChanged(nameof(HubLabel));
        OnPropertyChanged(nameof(NeedsSetup));
    }

    public async Task RefreshAllAsync(bool force = false)
    {
        if (_client is not { } hub || ReferenceEquals(_refreshing, hub)) return;
        _refreshing = hub;
        try
        {
            HubHealth health;
            try { health = await hub.GetHealthAsync(); }
            catch (HubException e)
            {
                if (ReferenceEquals(_client, hub))
                {
                    Status = e.IsUnauthorized ? ConnectionStatus.Unauthorized : ConnectionStatus.Unreachable;
                    StatusDetail = e.Message;
                }
                return;
            }
            if (!ReferenceEquals(_client, hub)) return;
            if (!health.Ok)
            {
                Status = ConnectionStatus.Unreachable;
                StatusDetail = "OpenAGI did not report a healthy runtime.";
                return;
            }
            if (health.FirstRun)
            {
                Status = ConnectionStatus.SetupRequired;
                StatusDetail = "Finish setting up the model on the Hub.";
                return;
            }
            // Check a protected route too: health is public even with stale credentials.
            await RefreshFleetAsync(force);
            if (!ReferenceEquals(_client, hub) || Status == ConnectionStatus.Unauthorized) return;
            Status = ConnectionStatus.Connected;
            StatusDetail = null;
            await Task.WhenAll(Supervisor.RefreshAsync(), Models.RefreshAsync());
        }
        finally { if (ReferenceEquals(_refreshing, hub)) _refreshing = null; }
    }

    public async Task RefreshFleetAsync(bool forceHierarchy = false, CancellationToken ct = default)
    {
        if (_client is not { } hub) return;
        try
        {
            var state = await hub.GetFleetStateAsync(ct).ConfigureAwait(false);
            if (ct.IsCancellationRequested || !ReferenceEquals(_client, hub)) return;
            IReadOnlyList<HierarchyProject>? hierarchy = null;
            var hierarchyAge = DateTimeOffset.UtcNow - new DateTimeOffset(Volatile.Read(ref _hierarchyAtTicks), TimeSpan.Zero);
            if (forceHierarchy || hierarchyAge > TimeSpan.FromMinutes(1))
            {
                try
                {
                    hierarchy = await hub.GetHierarchyAsync(ct: ct).ConfigureAwait(false);
                }
                catch (HubException) { /* non-fatal: sidebar falls back to live threads, like the Mac */ }
            }
            if (ct.IsCancellationRequested || !ReferenceEquals(_client, hub)) return;
            await RunOnUiAsync(() =>
            {
                if (ct.IsCancellationRequested || !ReferenceEquals(_client, hub)) return;
                if (hierarchy is not null)
                {
                    _hierarchy = hierarchy;
                    Volatile.Write(ref _hierarchyAtTicks, DateTimeOffset.UtcNow.Ticks);
                }
                if (Status == ConnectionStatus.Unauthorized) Status = ConnectionStatus.Connecting;
                NeedsYou.Apply(state);
                Workspaces.Apply(state, _hierarchy);
                NeedsYou.Error = null;
            }).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (HubException e)
        {
            if (ct.IsCancellationRequested || !ReferenceEquals(_client, hub)) return;
            await RunOnUiAsync(() =>
            {
                if (ct.IsCancellationRequested || !ReferenceEquals(_client, hub)) return;
                if (e.IsUnauthorized) { Status = ConnectionStatus.Unauthorized; StatusDetail = e.Message; }
                else if (e.Status == System.Net.HttpStatusCode.ServiceUnavailable || e.Status == System.Net.HttpStatusCode.NotFound)
                    NeedsYou.Error = "The Supervisor isn't running on this Hub.";
                else NeedsYou.Error = e.Message;
            }).ConfigureAwait(false);
        }
    }

    private async Task StartSessionAsync()
    {
        if (_client is not { } hub || string.IsNullOrWhiteSpace(NewSessionPrompt)) return;
        try
        {
            LastStartedThreadKey = await hub.StartAgentSessionAsync(NewSessionPrompt, Models.Selected?.Id, Models.Effort);
            NewSessionPrompt = "";
            await RefreshFleetAsync(forceHierarchy: true);
        }
        catch (HubException e) { Models.Error = e.Message; }
    }

    // ---------- background refresh ----------

    private void StartLoop()
    {
        _loopCts = new CancellationTokenSource();
        var ct = _loopCts.Token;
        _ = PollLoopAsync(ct);
        _ = EventLoopAsync(ct);
    }

    private async Task StopLoopAsync()
    {
        if (_loopCts is null) return;
        await _loopCts.CancelAsync();
        _loopCts.Dispose();
        _loopCts = null;
    }

    /// Poll every 10 s as a safety net (the Mac polls health every 5 s).
    private async Task PollLoopAsync(CancellationToken ct)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(10));
        try
        {
            while (await timer.WaitForNextTickAsync(ct))
            {
                if (Status == ConnectionStatus.SetupRequired) continue;
                await RefreshAllAsync();
                if (AgentChat.HasSession) await AgentChat.RefreshAsync();
            }
        }
        catch (OperationCanceledException) { }
    }

    /// /events pushes: refresh the relevant pane immediately; reconnect after 5 s like SSEDelegate.swift.
    private async Task EventLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested && _client is { } hub)
        {
            try
            {
                await foreach (var e in hub.EventsAsync(ct))
                    await OnHubEventAsync(e.Event, e.Data, ct);
            }
            catch (OperationCanceledException) { return; }
            catch (Exception) { /* fall through to reconnect */ }
            try { await Task.Delay(TimeSpan.FromSeconds(5), ct); } catch (OperationCanceledException) { return; }
        }
    }

    public static (bool Fleet, bool Supervisor) ClassifyEvent(string name, string data) => name switch
    {
        "fleet" or "pending-action" or "pending-action-resolved" or "clarification-created" or "clarification-resolved" => (true, false),
        "outreach" or "outreach-resolved" or "outreach-updated" => (data.Contains("fleet-question", StringComparison.Ordinal), false),
        "conversation.updated" or "message" => (false, true),
        _ => (false, false),
    };

    private int _fleetEventPending;
    private int _supervisorEventPending;

    private Task OnHubEventAsync(string name, string data, CancellationToken ct)
    {
        var (fleet, supervisor) = ClassifyEvent(name, data);
        if (fleet && Status == ConnectionStatus.Connected && Interlocked.Exchange(ref _fleetEventPending, 1) == 0)
        {
            _ = Task.Run(async () =>
            {
                try { await RefreshFleetAsync(ct: ct).ConfigureAwait(false); }
                finally { Interlocked.Exchange(ref _fleetEventPending, 0); }
            });
        }
        if (supervisor && Interlocked.Exchange(ref _supervisorEventPending, 1) == 0)
        {
            _ = Task.Run(async () =>
            {
                try { await Supervisor.RefreshAsync(ct).ConfigureAwait(false); }
                finally { Interlocked.Exchange(ref _supervisorEventPending, 0); }
            });
        }
        return Task.CompletedTask;
    }

    public async ValueTask DisposeAsync()
    {
        await DisconnectAsync();
    }
}
