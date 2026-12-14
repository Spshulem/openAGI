using System.Collections.ObjectModel;
using OpenAGI.Core.Hub;
using OpenAGI.Core.Models;
using OpenAGI.Core.Workspaces;

namespace OpenAGI.Core.ViewModels;

/// Viewer + composer for one agent session, with its live model / effort settings.
public sealed class AgentChatViewModel : ObservableObject
{
    private readonly Func<IHubClient?> _client;
    private SessionBrief? _session;
    private string _draft = "";
    private string? _error;
    private string? _notice;
    private bool _loading;
    private SessionSettings? _settings;
    private string? _selectedModel;
    private string? _selectedEffort;
    private bool _settingsAvailable;

    public AgentChatViewModel(Func<IHubClient?> client)
    {
        _client = client;
        SendCommand = new AsyncCommand(SendAsync, () => Session is not null && !string.IsNullOrWhiteSpace(Draft));
        ApplySettingsCommand = new AsyncCommand(ApplySettingsAsync, () => SettingsDirty);
    }

    public ObservableCollection<ChatLine> Messages { get; } = [];
    public ObservableCollection<string> ModelOptions { get; } = [];
    public ObservableCollection<string> EffortOptions { get; } = [];
    public AsyncCommand SendCommand { get; }
    public AsyncCommand ApplySettingsCommand { get; }

    public SessionBrief? Session { get => _session; private set { if (Set(ref _session, value)) { OnPropertyChanged(nameof(HasSession)); OnPropertyChanged(nameof(Title)); } } }
    public bool HasSession => Session is not null;
    public string Title => Session?.Title ?? "Select an agent";
    public string Draft { get => _draft; set { if (Set(ref _draft, value)) SendCommand.RaiseCanExecuteChanged(); } }
    public string? Error { get => _error; set => Set(ref _error, value); }
    public string? Notice { get => _notice; set => Set(ref _notice, value); }
    public bool IsLoading { get => _loading; private set => Set(ref _loading, value); }
    public bool SettingsAvailable { get => _settingsAvailable; private set => Set(ref _settingsAvailable, value); }

    public string? SelectedModel
    {
        get => _selectedModel;
        set { if (Set(ref _selectedModel, value)) { OnPropertyChanged(nameof(SettingsDirty)); ApplySettingsCommand.RaiseCanExecuteChanged(); } }
    }

    public string? SelectedEffort
    {
        get => _selectedEffort;
        set { if (Set(ref _selectedEffort, value)) { OnPropertyChanged(nameof(SettingsDirty)); ApplySettingsCommand.RaiseCanExecuteChanged(); } }
    }

    public bool SettingsDirty => _settings is not null &&
        ((SelectedModel is not null && SelectedModel != _settings.Model) || (SelectedEffort is not null && SelectedEffort != _settings.ReasoningEffort));

    internal void Reset()
    {
        Session = null;
        Messages.Clear();
        ModelOptions.Clear();
        EffortOptions.Clear();
        Draft = "";
        Error = Notice = null;
        _settings = null;
        SettingsAvailable = IsLoading = false;
    }

    public async Task OpenAsync(SessionBrief session)
    {
        Session = session;
        Messages.Clear();
        Error = Notice = null;
        _settings = null;
        SettingsAvailable = false;
        ModelOptions.Clear();
        EffortOptions.Clear();
        await RefreshAsync();
        await LoadSettingsAsync();
    }

    public async Task RefreshAsync()
    {
        if (_client() is not { } hub || Session is not { } s) return;
        if (!HubClient.IsValidThreadKey(s.Id))
        {
            Notice = "This session's transcript isn't available from the Hub.";
            return;
        }
        IsLoading = true;
        try
        {
            var detail = await hub.GetThreadAsync(s.Id, 60);
            if (!ReferenceEquals(_client(), hub) || Session?.Id != s.Id) return; // switched while loading
            Messages.SyncTo(detail.Messages.Select(m => new ChatLine(m.Id, m.IsOwner ? "You" : (m.Actor ?? s.Title), m.Text, m.At, m.IsOwner)).ToList());
            Notice = detail.UnavailableReason;
            Error = null;
        }
        catch (HubException e) { if (ReferenceEquals(_client(), hub) && Session?.Id == s.Id) Error = e.Message; }
        finally { if (ReferenceEquals(_client(), hub) && Session?.Id == s.Id) IsLoading = false; }
    }

    private async Task LoadSettingsAsync()
    {
        if (_client() is not { } hub || Session is not { } s) return;
        // Per-session settings are owner-only on the Hub (not on the paired-node allowlist).
        if (hub.Connection.Mode != HubAuthMode.LocalOwner || !s.Id.StartsWith("paseo:", StringComparison.Ordinal)) return;
        try
        {
            var settings = await hub.GetThreadSettingsAsync(s.Id);
            if (settings is null || !ReferenceEquals(_client(), hub) || Session?.Id != s.Id) return;
            ApplySettings(settings);
        }
        catch (HubException) { SettingsAvailable = false; }
    }

    internal void ApplySettings(SessionSettings settings)
    {
        _settings = settings;
        ModelOptions.SyncTo(settings.ModelOptions.Count > 0 ? settings.ModelOptions : ModelCatalog.Curated.Select(m => m.Id).ToList());
        EffortOptions.SyncTo(settings.EffortOptions.Count > 0 ? settings.EffortOptions : ["low", "medium", "high", "xhigh"]);
        _selectedModel = settings.Model;
        _selectedEffort = settings.ReasoningEffort ?? ModelCatalog.DefaultEffort;
        OnPropertyChanged(nameof(SelectedModel));
        OnPropertyChanged(nameof(SelectedEffort));
        OnPropertyChanged(nameof(SettingsDirty));
        SettingsAvailable = true;
        ApplySettingsCommand.RaiseCanExecuteChanged();
    }

    private async Task ApplySettingsAsync()
    {
        if (_client() is not { } hub || Session is not { } s || _settings is null) return;
        try
        {
            var model = SelectedModel != _settings.Model ? SelectedModel : null;
            var effort = SelectedEffort != _settings.ReasoningEffort ? SelectedEffort : null;
            var updated = await hub.UpdateThreadSettingsAsync(s.Id, model, effort, _settings.TargetFingerprint);
            if (!ReferenceEquals(_client(), hub) || Session?.Id != s.Id) return;
            if (updated is not null) ApplySettings(updated);
            Notice = "Settings applied — they take effect on the agent's next turn.";
            Error = null;
        }
        catch (HubException e) { Error = e.Message; }
    }

    public async Task SendAsync()
    {
        if (_client() is not { } hub || Session is not { } s || string.IsNullOrWhiteSpace(Draft)) return;
        var text = Draft.Trim();
        Draft = "";
        Messages.Add(new ChatLine("local-" + Guid.NewGuid().ToString("N"), "You", text, DateTimeOffset.Now.ToString("o"), true, IsPending: true));
        try
        {
            await hub.SendToAgentAsync(s.Id, text);
            if (!ReferenceEquals(_client(), hub) || Session?.Id != s.Id) return;
            Error = null;
            await RefreshAsync();
        }
        catch (HubException e)
        {
            if (!ReferenceEquals(_client(), hub) || Session?.Id != s.Id) return;
            Error = e.Message;
            if (string.IsNullOrEmpty(Draft)) Draft = text;
        }
    }
}
