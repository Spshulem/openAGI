using System.Collections.ObjectModel;
using System.Text.Json;
using System.Windows;

namespace OpenAGI.Windows;

public partial class MainWindow : Window
{
    private readonly OpenAgiApiClient _api = new();
    private readonly SecureTokenStore _tokens = new();
    private readonly ObservableCollection<SessionSummary> _sessions = new();

    public MainWindow()
    {
        InitializeComponent();
        SessionsList.ItemsSource = _sessions;
        TokenBox.Password = _tokens.Load() ?? string.Empty;
    }

    private async void PairButton_Click(object sender, RoutedEventArgs e)
    {
        await ConnectAsync(saveToken: true);
    }

    private async void RefreshButton_Click(object sender, RoutedEventArgs e)
    {
        await ConnectAsync(saveToken: false);
    }

    private async Task ConnectAsync(bool saveToken)
    {
        SetBusy(true);
        try
        {
            var token = TokenBox.Password.Trim();
            _api.Configure(HubUrlBox.Text, token);
            var health = await _api.GetHealthAsync();
            if (health.FirstRun)
                throw new InvalidOperationException("This hub is still in first-run setup. Finish setup in the hub's supported setup flow, then pair again.");
            if (saveToken && !string.IsNullOrWhiteSpace(token)) _tokens.Save(token);
            ConnectionText.Text = $"Connected · provider {health.Status?.AgentHost?.Provider ?? "unknown"} · {DateTime.Now:t}";
            try
            {
                var state = await _api.GetSupervisorStateAsync();
                SupervisorText.Text = state is null
                    ? "Supervisor is unavailable on this hub."
                    : $"Mode: {state.Mode ?? "unknown"}\nOpen questions: {state.Questions?.Count ?? 0}\nLast owner acknowledgement: {state.LastOwnerAckAt ?? "none"}";
            }
            catch (Exception error) { SupervisorText.Text = $"Supervisor status unavailable: {error.Message}"; }
            _sessions.Clear();
            foreach (var session in await _api.GetSessionsAsync()) _sessions.Add(session);
        }
        catch (Exception error)
        {
            ConnectionText.Text = $"Connection failed: {error.Message}";
        }
        finally { SetBusy(false); }
    }

    private async void SessionsList_SelectionChanged(object sender, System.Windows.Controls.SelectionChangedEventArgs e)
    {
        if (SessionsList.SelectedItem is not SessionSummary summary) return;
        try
        {
            var session = await _api.GetSessionAsync(summary.Id);
            SessionTitle.Text = session.Id;
            SessionMeta.Text = $"{session.Messages.Count} messages · {summary.UpdatedAt ?? "unknown update time"}";
            MessagesList.ItemsSource = session.Messages.Select(message => new MessageRow(message.Role ?? "unknown", DisplayContent(message.Content))).ToList();
        }
        catch (Exception error) { SessionTitle.Text = $"Could not open session: {error.Message}"; MessagesList.ItemsSource = null; }
    }

    private void SetBusy(bool busy)
    {
        PairButton.IsEnabled = !busy;
        ConnectionText.Text = busy ? "Connecting…" : ConnectionText.Text;
    }

    private static string DisplayContent(JsonElement content)
        => content.ValueKind == JsonValueKind.String ? content.GetString() ?? "" : content.GetRawText();

    public sealed record MessageRow(string Role, string DisplayContent);
}
