using OpenAGI.Core.Hub;
using OpenAGI.Core.Models;

namespace OpenAGI.Core.ViewModels;

/// Supervisor model picker (POST /settings/models) plus the reasoning effort used
/// for new agent sessions (POST /fleet/api/sessions/start `effort`, default medium).
/// The Hub applies "medium" to Supervisor turns itself; it has no HTTP field for it.
public sealed class ModelPickerViewModel(Func<IHubClient?> client) : ObservableObject
{
    private ModelOption? _selected = ModelCatalog.Default;
    private string _effort = ModelCatalog.DefaultEffort;
    private string? _activeLabel;
    private string? _error;
    private bool _switching;

    public IReadOnlyList<ModelOption> Models => ModelCatalog.Curated;
    public IReadOnlyList<string> Efforts => ModelCatalog.ReasoningEfforts;

    public ModelOption? Selected { get => _selected; set => Set(ref _selected, value); }
    public string Effort { get => _effort; set => Set(ref _effort, ModelCatalog.NormalizeEffort(value) ?? ModelCatalog.DefaultEffort); }
    public string? ActiveLabel { get => _activeLabel; private set => Set(ref _activeLabel, value); }
    public string? Error { get => _error; set => Set(ref _error, value); }
    public bool IsSwitching { get => _switching; private set => Set(ref _switching, value); }

    public void Apply(ModelSettings s)
    {
        ActiveLabel = s.ActiveModel is { } m ? ModelCatalog.DisplayName(m) : s.Preference;
        if (ModelCatalog.Find(s.ActiveModel) is { } known) { _selected = known; OnPropertyChanged(nameof(Selected)); }
    }

    public async Task RefreshAsync()
    {
        if (client() is not { } hub) return;
        try { Apply(await hub.GetModelSettingsAsync()); Error = null; }
        catch (HubException e) { Error = e.IsUnauthorized ? null : e.Message; }
    }

    public async Task SelectAsync(ModelOption model)
    {
        if (client() is not { } hub || IsSwitching) return;
        IsSwitching = true;
        try
        {
            Apply(await hub.SelectModelAsync(model));
            Selected = model;
            Error = null;
        }
        catch (HubException e) { Error = e.Message; }
        finally { IsSwitching = false; }
    }
}
