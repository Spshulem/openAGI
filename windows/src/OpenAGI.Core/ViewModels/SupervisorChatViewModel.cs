using System.Collections.ObjectModel;
using OpenAGI.Core.Hub;
using OpenAGI.Core.Models;

namespace OpenAGI.Core.ViewModels;

/// #general — streamed replies and the shared Hub queue.
public sealed class SupervisorChatViewModel : ObservableObject
{
    private readonly Func<IHubClient?> _client;
    private readonly SynchronizationContext? _uiContext;
    private readonly Func<Action, Task> _runOnUi;
    private string _draft = "";
    private string _streamingText = "";
    private string? _turnStatus;
    private string? _error;
    private string? _historyError;
    private string? _queueError;
    private string? _queueNotice;
    private string? _activeRequestId;
    private string? _focusedCardId;
    private CancellationTokenSource? _sendCts;
    private SupervisorQueueSnapshot? _queue;
    private SupervisorTurnProgress? _remoteTurn;
    private (string Id, string Text, string? Card)? _pendingQueueSend;
    private (string Id, string Text, string? Card)? _pendingStreamSend;
    private int _historyRequest;
    private int _historyApplied;
    private bool _queueBusy;

    public SupervisorChatViewModel(Func<IHubClient?> client, Func<Action, Task>? runOnUi = null)
    {
        _client = client;
        _uiContext = SynchronizationContext.Current;
        _runOnUi = runOnUi ?? (action => UiThread.RunAsync(_uiContext, null, action));
        SendCommand = new AsyncCommand(SendAsync, () => CanSend);
        StopCommand = new AsyncCommand(() => StopAsync(), () => CanStop);
    }

    public ObservableCollection<ChatLine> Messages { get; } = [];
    public ObservableCollection<SupervisorQueueItem> QueueItems { get; } = [];
    public AsyncCommand SendCommand { get; }
    public AsyncCommand StopCommand { get; }

    public string Draft
    {
        get => _draft;
        set { if (Set(ref _draft, value)) UpdateControls(); }
    }

    public string StreamingText { get => _streamingText; private set => Set(ref _streamingText, value); }
    public string? TurnStatus { get => _turnStatus; private set => Set(ref _turnStatus, value); }
    public string? Error { get => _error; set => Set(ref _error, value); }
    public string? QueueError { get => _queueError; private set => Set(ref _queueError, value); }
    public string? QueueNotice { get => _queueNotice; private set => Set(ref _queueNotice, value); }
    public bool QueueBusy
    {
        get => _queueBusy;
        private set { if (Set(ref _queueBusy, value)) UpdateControls(); }
    }
    public bool IsSending => _activeRequestId is not null;
    public bool HasQueue => _queue is not null;
    private (string Id, string Text, string? Card)? StreamRetry =>
        _pendingStreamSend is { } retry && retry.Text == Draft.Trim() && retry.Card == FocusedCardId ? retry : null;
    public bool ShouldQueue => StreamRetry is null && HasQueue && (IsSending || _remoteTurn is not null || QueueItems.Count > 0);
    public bool CanSend => _client() is not null && (!IsSending || ShouldQueue) && !QueueBusy && !string.IsNullOrWhiteSpace(Draft);
    private string? StoppableRequest => _activeRequestId ?? _remoteTurn?.RequestId ?? QueueItems.FirstOrDefault(item => item.IsRunning)?.RequestId;
    public bool CanStop => _client() is not null && StoppableRequest is not null;

    /// The #needs-you card the owner is asking about (sent as focusedCardId).
    public string? FocusedCardId { get => _focusedCardId; set => Set(ref _focusedCardId, value); }

    public async Task RefreshAsync(CancellationToken ct = default)
    {
        if (_client() is not { } client) return;
        var request = Interlocked.Increment(ref _historyRequest);
        try
        {
            var history = await client.GetSupervisorMessagesAsync(50, ct).ConfigureAwait(false);
            if (ct.IsCancellationRequested || !ReferenceEquals(client, _client())) return;
            await _runOnUi(() =>
            {
                if (ct.IsCancellationRequested || !ReferenceEquals(client, _client())) return;
                // Queue revisions and history reads can arrive out of order.
                ApplyQueue(history.Queue);
                if (request < _historyApplied) return;
                _historyApplied = request;
                if (Error == _historyError) Error = null;
                _historyError = null;
                ApplyHistory(history);
            }).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (HubException e)
        {
            if (ct.IsCancellationRequested || !ReferenceEquals(client, _client())) return;
            await _runOnUi(() =>
            {
                if (ct.IsCancellationRequested || !ReferenceEquals(client, _client())) return;
                if (request >= _historyApplied && (Error is null || Error == _historyError))
                    Error = _historyError = e.Message;
            }).ConfigureAwait(false);
        }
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
        _remoteTurn = history.InFlight.FirstOrDefault(t => t.RequestId != _activeRequestId && t.Stage != "queued");
        if (!IsSending) TurnStatus = _remoteTurn?.Describe();
        UpdateControls();
    }

    internal void ApplyQueue(SupervisorQueueSnapshot? queue)
    {
        if (queue is null || (_queue is not null && queue.Revision < _queue.Revision)) return;
        _queue = queue;
        QueueItems.SyncTo(queue.Items);
        UpdateControls();
    }

    public static ChatLine ToLine(SupervisorMessage m) => new(
        m.Id, m.IsUser ? (m.SourceName ?? "You") : "Supervisor", m.Text, m.At, m.IsUser);

    public async Task SendAsync()
    {
        if (!CanSend || _client() is not { } client) return;
        var text = Draft.Trim();
        var card = FocusedCardId;
        if (_pendingQueueSend is { } previous && previous.Text == text && previous.Card == card)
        {
            await EnqueueAsync(client, previous);
            return;
        }
        var requestId = StreamRetry?.Id ?? HubClient.NewRequestId();
        if (ShouldQueue)
        {
            await EnqueueAsync(client, (requestId, text, card));
            return;
        }

        var cts = new CancellationTokenSource();
        _pendingStreamSend = null;
        _sendCts = cts;
        _activeRequestId = requestId;
        Draft = "";
        FocusedCardId = null;
        Error = null;
        OnPropertyChanged(nameof(IsSending));
        UpdateControls();
        Messages.Add(new ChatLine("local-" + requestId, "You", text, DateTimeOffset.Now.ToString("o"), true, IsPending: true));
        StreamingText = "";
        TurnStatus = "Sending";
        void KeepUncertainDraft()
        {
            _pendingStreamSend = (requestId, text, card);
            if (string.IsNullOrEmpty(Draft)) { FocusedCardId = card; Draft = text; }
        }

        try
        {
            var finished = false;
            var streamBuffer = new System.Text.StringBuilder();
            var lastFlushMs = Environment.TickCount64 - 100;
            void FlushStreamBuffer(bool force = false)
            {
                var now = Environment.TickCount64;
                if (!force && now - lastFlushMs < 50) return;
                lastFlushMs = now;
                var next = streamBuffer.ToString();
                if (next != _streamingText) StreamingText = next;
            }
            await foreach (var update in client.SendSupervisorMessageAsync(text, requestId, card, cts.Token))
            {
                if (!ReferenceEquals(client, _client())) return;
                switch (update)
                {
                    case SupervisorStreamUpdate.Status s:
                        FlushStreamBuffer(force: true);
                        TurnStatus = new SupervisorTurnProgress(requestId, s.Stage, s.Tool, null).Describe();
                        break;
                    case SupervisorStreamUpdate.Delta d:
                        if (d.Reset) { streamBuffer.Clear(); }
                        streamBuffer.Append(d.Text);
                        FlushStreamBuffer(force: false);
                        break;
                    case SupervisorStreamUpdate.Final f:
                        finished = true;
                        if (!string.IsNullOrWhiteSpace(f.Text))
                        {
                            streamBuffer.Clear();
                            streamBuffer.Append(f.Text);
                        }
                        FlushStreamBuffer(force: true);
                        break;
                    case SupervisorStreamUpdate.Failure f:
                        finished = true;
                        FlushStreamBuffer(force: true);
                        if (f.Code is not ("stopped" or "removed")) Error = f.Error;
                        break;
                }
            }
            FlushStreamBuffer(force: true);
            if (!finished && ReferenceEquals(client, _client()))
            {
                Error = "The live reply disconnected. Send the same draft to reconnect.";
                KeepUncertainDraft();
            }
        }
        catch (OperationCanceledException) when (cts.IsCancellationRequested) { }
        catch (Exception e) when (e is IOException or HttpRequestException or OperationCanceledException)
        {
            if (ReferenceEquals(client, _client()))
            {
                Error = "The live reply disconnected. Send the same draft to reconnect.";
                KeepUncertainDraft();
            }
        }
        catch (HubException e)
        {
            if (ReferenceEquals(client, _client()))
            {
                Error = e.Code == "agent-host-disabled" ? "No model is set up on this Hub yet. Finish setup in the browser." : e.Message;
                if (e.Status is null || (int)e.Status >= 500) KeepUncertainDraft();
                else if (string.IsNullOrEmpty(Draft)) { FocusedCardId = card; Draft = text; }
            }
        }
        finally
        {
            try
            {
                if (ReferenceEquals(client, _client())) await RefreshAsync();
                if (ReferenceEquals(_sendCts, cts))
                {
                    var pending = Messages.FirstOrDefault(line => line.Id == "local-" + requestId);
                    if (pending is not null) Messages.Remove(pending);
                    _activeRequestId = null;
                    _sendCts = null;
                    StreamingText = "";
                    TurnStatus = _remoteTurn?.Describe();
                    OnPropertyChanged(nameof(IsSending));
                    UpdateControls();
                }
            }
            finally { cts.Dispose(); }
        }
    }

    private async Task EnqueueAsync(IHubClient client, (string Id, string Text, string? Card) submission)
    {
        QueueBusy = true;
        QueueError = QueueNotice = null;
        _pendingQueueSend = submission;
        try
        {
            var result = await client.EnqueueSupervisorAsync(submission.Text, submission.Id, submission.Card);
            if (!ReferenceEquals(client, _client())) return;
            ApplyQueue(result.Queue);
            _pendingQueueSend = null;
            if (Draft.Trim() == submission.Text && FocusedCardId == submission.Card) { Draft = ""; FocusedCardId = null; }
            QueueNotice = "Message accepted by the Hub.";
        }
        catch (HubException e)
        {
            if (!ReferenceEquals(client, _client())) return;
            QueueError = e.Message;
            // A retry of unchanged text uses the same ID if delivery was uncertain.
            if (e.Status is not null && (int)e.Status < 500) _pendingQueueSend = null;
        }
        finally { if (ReferenceEquals(client, _client())) QueueBusy = false; }
    }

    // Bind the full editor lifetime to the original connection and revision.
    // A renewal must finish before Save or Cancel so a late response cannot
    // re-acquire a lease that was already released.
    public async Task<QueueEditor?> OpenEditorAsync(SupervisorQueueItem item)
    {
        if (!item.CanEdit || QueueBusy || _client() is not { } client) return null;
        var editor = new QueueEditor(this, client, item);
        if (await editor.RenewAsync()) return editor;
        await editor.DisposeAsync();
        return null;
    }

    public sealed class QueueEditor(SupervisorChatViewModel vm, IHubClient client, SupervisorQueueItem item) : IAsyncDisposable
    {
        private readonly SemaphoreSlim _gate = new(1, 1);
        private bool _closed, _held;

        public Task<bool> RenewAsync() => ApplyAsync(SupervisorQueueAction.Hold);
        public Task<bool> SaveAsync(string text) => string.IsNullOrWhiteSpace(text)
            ? Task.FromResult(false) : ApplyAsync(SupervisorQueueAction.Edit, text.Trim());

        private async Task<bool> ApplyAsync(SupervisorQueueAction action, string? text = null)
        {
            await _gate.WaitAsync();
            try
            {
                if (_closed || (action != SupervisorQueueAction.Release && !ReferenceEquals(client, vm._client()))) return false;
                if (action == SupervisorQueueAction.Release && !_held) return false;
                var result = await client.UpdateSupervisorQueueAsync(item, action, text);
                var current = result.Queue?.Items.FirstOrDefault(i => i.RequestId == item.RequestId);
                _held = current is { State: "held", HeldByMe: true };
                if (action != SupervisorQueueAction.Hold) _closed = true;
                if (!ReferenceEquals(client, vm._client())) return false;
                vm.ApplyQueue(result.Queue);
                if (action == SupervisorQueueAction.Hold && (!_held || current?.Revision != item.Revision))
                {
                    vm.QueueError = "The Hub did not confirm the edit hold for this revision. Refresh the queue.";
                    return false;
                }
                if (action != SupervisorQueueAction.Release) vm.QueueError = null;
                return true;
            }
            catch (HubException e)
            {
                if (ReferenceEquals(client, vm._client())) vm.QueueError = e.Message;
                return false;
            }
            finally { _gate.Release(); }
        }

        public async ValueTask DisposeAsync()
        {
            await ApplyAsync(SupervisorQueueAction.Release);
            _closed = true;
        }
    }

    public async Task<bool> UpdateQueueAsync(SupervisorQueueItem item, SupervisorQueueAction action, string? text = null)
    {
        if (_client() is not { } client || QueueBusy || !item.CanEdit || (action == SupervisorQueueAction.Edit && string.IsNullOrWhiteSpace(text))) return false;
        QueueBusy = true;
        QueueError = QueueNotice = null;
        try
        {
            var result = await client.UpdateSupervisorQueueAsync(item, action, text?.Trim());
            if (!ReferenceEquals(client, _client())) return false;
            ApplyQueue(result.Queue);
            if (action == SupervisorQueueAction.SendNow) QueueNotice = StopNotice(result);
            return true;
        }
        catch (HubException e)
        {
            if (ReferenceEquals(client, _client()))
            {
                QueueError = e.Message;
                if (e.IsConflict) await RefreshAsync();
            }
            return false;
        }
        finally { if (ReferenceEquals(client, _client())) QueueBusy = false; }
    }

    public async Task StopAsync(string? requestId = null)
    {
        if ((requestId ?? StoppableRequest) is not { } id || _client() is not { } client || QueueBusy) return;
        QueueBusy = true;
        QueueError = QueueNotice = null;
        try
        {
            var result = await client.InterruptSupervisorAsync(id);
            if (!ReferenceEquals(client, _client())) return;
            QueueNotice = StopNotice(result);
            await RefreshAsync();
        }
        catch (HubException e) { if (ReferenceEquals(client, _client())) QueueError = e.Message; }
        finally { if (ReferenceEquals(client, _client())) QueueBusy = false; }
    }

    private static string? StopNotice(SupervisorQueueResult result) => result.Status switch
    {
        "stopping" when result.Tool is { } tool => $"Stopping after {tool} finishes.",
        "stopping" => "Stopping the current reply.",
        "interrupted" => "Reply stopped.",
        "not_found" or "finished" => "That reply is no longer running.",
        _ => null,
    };

    public void Reset()
    {
        // The send owns the cancellation source and disposes it as it unwinds.
        _sendCts?.Cancel();
        _sendCts = null;
        _activeRequestId = null;
        _remoteTurn = null;
        _queue = null;
        _pendingQueueSend = _pendingStreamSend = null;
        Messages.Clear();
        QueueItems.Clear();
        Draft = StreamingText = "";
        FocusedCardId = Error = _historyError = QueueError = QueueNotice = TurnStatus = null;
        QueueBusy = false;
        OnPropertyChanged(nameof(IsSending));
        UpdateControls();
    }

    public void NotifyClientChanged() => UpdateControls();

    private void UpdateControls()
    {
        SendCommand.RaiseCanExecuteChanged();
        StopCommand.RaiseCanExecuteChanged();
        OnPropertyChanged(nameof(CanSend));
        OnPropertyChanged(nameof(ShouldQueue));
        OnPropertyChanged(nameof(CanStop));
    }
}
