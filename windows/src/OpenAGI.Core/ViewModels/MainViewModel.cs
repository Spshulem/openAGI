using OpenAGI.Core.Hub;
using OpenAGI.Core.Models;

namespace OpenAGI.Core.ViewModels;

public enum ConnectionStatus { Disconnected, Connecting, Connected, Unreachable, Unauthorized }

/// Root view model: owns the Hub connection and the four panes
/// (Workspaces sidebar, #general, #needs-you, agent chat) plus the model picker.
public sealed class MainViewModel : ObservableObject, IAsyncDisposable
{
    private readonly IConnectionStore _store;
    private readonly Func<HubConnection, IHubClient> _clientFactory;
    private readonly Func<PairingLink, string, Task<HubConnection>> _pair;
    private IHubClient? _client;
    private ConnectionStatus _status;
    private string? _statusDetail;
    private string _pairingInput = "";
    private string _pairingServer = "";
    private string _pairingCode = "";
    private string? _pairingError;
    private CancellationTokenSource? _loopCts;
    private IReadOnlyList<HierarchyProject> _hierarchy = [];
    private DateTimeOffset _hierarchyAt = DateTimeOffset.MinValue;
    private int _refreshing;

    public MainViewModel(IConnectionStore store,
        Func<HubConnection, IHubClient>? clientFactory = null,
        Func<PairingLink, string, Task<HubConnection>>? pair = null)
    {
        _store = store;
        _clientFactory = clientFactory ?? (c => new HubClient(c));
        _pair = pair ?? ((link, name) => HubClient.PairAsync(link, name));
        Supervisor = new SupervisorChatViewModel(() => _client);
        NeedsYou = new NeedsYouViewModel(() => _client);
        Workspaces = new WorkspacesViewModel();
        AgentChat = new AgentChatViewModel(() => _client);
        Models = new ModelPickerViewModel(() => _client);
        ConnectLocalCommand = new AsyncCommand(ConnectLocalAsync);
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

    public IHubClient? Client => _client;
    public ConnectionStatus Status { get => _status; private set { if (Set(ref _status, value)) { OnPropertyChanged(nameof(IsConnected)); OnPropertyChanged(nameof(NeedsSetup)); StartSessionCommand.RaiseCanExecuteChanged(); } } }
    public string? StatusDetail { get => _statusDetail; private set => Set(ref _statusDetail, value); }
    public bool IsConnected => Status == ConnectionStatus.Connected || Status == ConnectionStatus.Unreachable;
    public bool NeedsSetup => _client is null || Status == ConnectionStatus.Unauthorized;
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

    /// Reuse a saved credential, else the local owner token; true when a Hub was configured.
    public async Task<bool> StartAsync()
    {
        var saved = _store.Load() ?? HubConnection.Local();
        if (saved is null)
        {
            Status = ConnectionStatus.Disconnected;
            StatusDetail = "Pair this PC with your OpenAGI Hub, or start OpenAGI on this PC.";
            OnPropertyChanged(nameof(NeedsSetup));
            return false;
        }
        await UseConnectionAsync(saved, persist: false);
        return true;
    }

    private async Task ConnectLocalAsync()
    {
        var local = HubConnection.Local();
        if (local is null)
        {
            PairingError = $"No OpenAGI owner token found in {Path.Combine(HubConnection.DefaultDataDir(), ".env")}. Run OpenAGI on this PC first (Start-OpenAGI.cmd), or pair with a Hub.";
            return;
        }
        PairingError = null;
        await UseConnectionAsync(local, persist: false);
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
        PairingError = null;
        Status = ConnectionStatus.Connecting;
        try
        {
            var conn = await _pair(link, DeviceName);
            await UseConnectionAsync(conn, persist: true);
            PairingInput = PairingCode = "";
        }
        catch (HubException e)
        {
            PairingError = e.Status switch
            {
                System.Net.HttpStatusCode.Unauthorized => "That code is invalid or expired. Generate a new one in OpenAGI.",
                System.Net.HttpStatusCode.TooManyRequests => "Too many incorrect codes. Wait 15 minutes and generate a new one.",
                _ => e.Message,
            };
            Status = ConnectionStatus.Disconnected;
        }
    }

    public async Task UseConnectionAsync(HubConnection connection, bool persist)
    {
        await StopLoopAsync();
        (_client as IDisposable)?.Dispose();
        _client = _clientFactory(connection);
        if (persist) _store.Save(connection);
        OnPropertyChanged(nameof(Client));
        OnPropertyChanged(nameof(HubLabel));
        Supervisor.NotifyClientChanged();
        Status = ConnectionStatus.Connecting;
        await RefreshAllAsync(force: true);
        StartLoop();
    }

    public async Task ForgetAsync()
    {
        await StopLoopAsync();
        _store.Clear();
        (_client as IDisposable)?.Dispose();
        _client = null;
        Status = ConnectionStatus.Disconnected;
        OnPropertyChanged(nameof(HubLabel));
        OnPropertyChanged(nameof(NeedsSetup));
        Supervisor.NotifyClientChanged();
    }

    public async Task RefreshAllAsync(bool force = false)
    {
        if (_client is not { } hub) return;
        if (Interlocked.Exchange(ref _refreshing, 1) == 1) return;
        try
        {
            try
            {
                await hub.GetHealthAsync();
            }
            catch (HubException e)
            {
                Status = e.IsUnauthorized ? ConnectionStatus.Unauthorized : ConnectionStatus.Unreachable;
                StatusDetail = e.Message;
                return;
            }
            await Task.WhenAll(Supervisor.RefreshAsync(), RefreshFleetAsync(force), Models.RefreshAsync());
            if (Status != ConnectionStatus.Unauthorized)
            {
                Status = ConnectionStatus.Connected;
                StatusDetail = null;
            }
        }
        finally { Interlocked.Exchange(ref _refreshing, 0); }
    }

    public async Task RefreshFleetAsync(bool forceHierarchy = false)
    {
        if (_client is not { } hub) return;
        try
        {
            var state = await hub.GetFleetStateAsync();
            if (forceHierarchy || DateTimeOffset.UtcNow - _hierarchyAt > TimeSpan.FromMinutes(1))
            {
                try { _hierarchy = await hub.GetHierarchyAsync(); _hierarchyAt = DateTimeOffset.UtcNow; }
                catch (HubException) { /* non-fatal: sidebar falls back to live threads, like the Mac */ }
            }
            NeedsYou.Apply(state);
            Workspaces.Apply(state, _hierarchy);
            NeedsYou.Error = null;
        }
        catch (HubException e)
        {
            if (e.IsUnauthorized) { Status = ConnectionStatus.Unauthorized; StatusDetail = e.Message; }
            else if (e.Status == System.Net.HttpStatusCode.ServiceUnavailable || e.Status == System.Net.HttpStatusCode.NotFound)
                NeedsYou.Error = "The Supervisor isn't running on this Hub.";
            else NeedsYou.Error = e.Message;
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
                    await OnHubEventAsync(e.Event, e.Data);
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

    private async Task OnHubEventAsync(string name, string data)
    {
        var (fleet, supervisor) = ClassifyEvent(name, data);
        if (fleet) await RefreshFleetAsync();
        if (supervisor && !Supervisor.IsSending) await Supervisor.RefreshAsync();
    }

    public async ValueTask DisposeAsync()
    {
        await StopLoopAsync();
        (_client as IDisposable)?.Dispose();
    }
}
