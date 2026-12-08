using System.Collections.ObjectModel;
using OpenAGI.Core.Hub;
using OpenAGI.Core.Models;

namespace OpenAGI.Core.ViewModels;

/// #general — the shared Supervisor conversation, with streamed replies.
public sealed class SupervisorChatViewModel : ObservableObject
{
    private readonly Func<IHubClient?> _client;
    private string _draft = "";
    private string _streamingText = "";
    private string? _turnStatus;
    private string? _error;
    private string? _activeRequestId;
    private string? _focusedCardId;
    private CancellationTokenSource? _sendCts;

    public SupervisorChatViewModel(Func<IHubClient?> client)
    {
        _client = client;
        SendCommand = new AsyncCommand(SendAsync, () => CanSend);
        StopCommand = new AsyncCommand(StopAsync, () => IsSending);
    }

    public ObservableCollection<ChatLine> Messages { get; } = [];
    public AsyncCommand SendCommand { get; }
    public AsyncCommand StopCommand { get; }

    public string Draft
    {
        get => _draft;
        set { if (Set(ref _draft, value)) SendCommand.RaiseCanExecuteChanged(); }
    }

    /// Text of the reply currently streaming in (delta frames), empty when idle.
    public string StreamingText { get => _streamingText; private set => Set(ref _streamingText, value); }
    public string? TurnStatus { get => _turnStatus; private set => Set(ref _turnStatus, value); }
    public string? Error { get => _error; set => Set(ref _error, value); }
    public bool IsSending => _activeRequestId is not null;
    public bool CanSend => !IsSending && !string.IsNullOrWhiteSpace(Draft) && _client() is not null;

    /// The #needs-you card the owner is asking about (sent as focusedCardId).
    public string? FocusedCardId { get => _focusedCardId; set => Set(ref _focusedCardId, value); }

    public async Task RefreshAsync(CancellationToken ct = default)
    {
        if (_client() is not { } client) return;
        try
        {
            var history = await client.GetSupervisorMessagesAsync(50, ct);
            ApplyHistory(history);
            Error = null;
        }
        catch (HubException e) { Error = e.Message; }
    }

    internal void ApplyHistory(SupervisorHistory history)
    {
        var lines = history.Messages.Select(ToLine).ToList();
        // Keep the optimistic user line until the Hub's copy arrives.
        if (_activeRequestId is { } rid && !history.Messages.Any(m => m.RequestId == rid && m.IsUser))
        {
            var pending = Messages.FirstOrDefault(l => l.Id == "local-" + rid);
            if (pending is not null) lines.Add(pending);
        }
        Messages.SyncTo(lines);
        if (!IsSending)
            TurnStatus = history.InFlight.FirstOrDefault()?.Describe();
    }

    public static ChatLine ToLine(SupervisorMessage m) => new(
        m.Id,
        m.IsUser ? (m.SourceName ?? "You") : "Supervisor",
        m.Text, m.At, m.IsUser);

    public async Task SendAsync()
    {
        if (_client() is not { } client || string.IsNullOrWhiteSpace(Draft) || IsSending) return;
        var text = Draft.Trim();
        var requestId = HubClient.NewRequestId();
        Draft = "";
        Error = null;
        _activeRequestId = requestId;
        OnPropertyChanged(nameof(IsSending));
        StopCommand.RaiseCanExecuteChanged();
        Messages.Add(new ChatLine("local-" + requestId, "You", text, DateTimeOffset.Now.ToString("o"), true, IsPending: true));
        StreamingText = "";
        TurnStatus = "Sending";
        _sendCts = new CancellationTokenSource();
        try
        {
            await foreach (var update in client.SendSupervisorMessageAsync(text, requestId, FocusedCardId, _sendCts.Token))
            {
                switch (update)
                {
                    case SupervisorStreamUpdate.Status s:
                        TurnStatus = new SupervisorTurnProgress(requestId, s.Stage, s.Tool, null).Describe();
                        break;
                    case SupervisorStreamUpdate.Delta d:
                        StreamingText = d.Reset ? d.Text : StreamingText + d.Text;
                        break;
                    case SupervisorStreamUpdate.Failure f when f.Code is "stopped" or "removed":
                        break;
                    case SupervisorStreamUpdate.Failure f:
                        Error = f.Error;
                        break;
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (HubException e)
        {
            Error = e.Message;
            if (e.Code == "agent-host-disabled" || e.Message.Contains("agent-host-disabled", StringComparison.Ordinal))
                Error = "No model is set up on this Hub yet. Pick a model above or finish setup in the browser.";
            // Put the text back so nothing typed is lost.
            if (string.IsNullOrEmpty(Draft)) Draft = text;
        }
        finally
        {
            _activeRequestId = null;
            _sendCts?.Dispose();
            _sendCts = null;
            OnPropertyChanged(nameof(IsSending));
            StopCommand.RaiseCanExecuteChanged();
            SendCommand.RaiseCanExecuteChanged();
            // The reload must not hide why the send failed.
            var sendError = Error;
            await RefreshAsync();
            if (sendError is not null) Error = sendError;
            StreamingText = "";
            TurnStatus = null;
        }
    }

    private async Task StopAsync()
    {
        if (_activeRequestId is not { } rid || _client() is not { } client) return;
        try { await client.InterruptSupervisorAsync(rid); }
        catch (HubException e) { Error = e.Message; _sendCts?.Cancel(); }
    }

    public void NotifyClientChanged()
    {
        SendCommand.RaiseCanExecuteChanged();
        OnPropertyChanged(nameof(CanSend));
    }
}
