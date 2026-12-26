using System.Net;
using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using OpenAGI.Core.Models;

namespace OpenAGI.Core.Hub;

public sealed class HubException(HttpStatusCode? status, string message, string? code = null) : Exception(message)
{
    public HttpStatusCode? Status { get; } = status;
    public string? Code { get; } = code;
    public bool IsUnauthorized => Status is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden;
    public bool IsConflict => Status is HttpStatusCode.Conflict;
}

public interface IHubClient
{
    HubConnection Connection { get; }
    Task<HubHealth> GetHealthAsync(CancellationToken ct = default);
    Task<SupervisorHistory> GetSupervisorMessagesAsync(int limit = 50, CancellationToken ct = default);
    IAsyncEnumerable<SupervisorStreamUpdate> SendSupervisorMessageAsync(string text, string requestId, string? focusedCardId = null, CancellationToken ct = default);
    Task<SupervisorQueueResult> InterruptSupervisorAsync(string requestId, CancellationToken ct = default);
    Task<SupervisorQueueResult> EnqueueSupervisorAsync(string text, string requestId, string? focusedCardId, CancellationToken ct = default);
    Task<SupervisorQueueResult> UpdateSupervisorQueueAsync(SupervisorQueueItem item, SupervisorQueueAction action, string? text = null, CancellationToken ct = default);
    Task<FleetState> GetFleetStateAsync(CancellationToken ct = default);
    Task<IReadOnlyList<HierarchyProject>> GetHierarchyAsync(int limit = 60, CancellationToken ct = default);
    Task<AgentThreadDetail> GetThreadAsync(string threadKey, int limit = 50, CancellationToken ct = default);
    Task SendToAgentAsync(string threadKey, string message, CancellationToken ct = default);
    Task<SessionSettings?> GetThreadSettingsAsync(string threadKey, CancellationToken ct = default);
    Task<SessionSettings?> UpdateThreadSettingsAsync(string threadKey, string? model, string? reasoningEffort, string? targetFingerprint, CancellationToken ct = default);
    Task ActOnCardAsync(DecisionCard card, CardAction action, bool confirmed, string? clarification = null, CancellationToken ct = default);
    Task AnswerQuestionAsync(string questionId, string? answer = null, string? reply = null, bool dismiss = false, CancellationToken ct = default);
    Task<string?> StartAgentSessionAsync(string prompt, string? model, string? effort, string? workspace = null, CancellationToken ct = default);
    Task<ModelSettings> GetModelSettingsAsync(CancellationToken ct = default);
    Task<ModelSettings> SelectModelAsync(ModelOption model, CancellationToken ct = default);
    IAsyncEnumerable<ServerSentEvent> EventsAsync(CancellationToken ct = default);
}

/// HTTP client for the OpenAGI Hub — the same routes the Mac app
/// (SharedSupervisorClient / FleetConsumer) and iOS app (DaemonClient) use.
public sealed class HubClient : IHubClient, IDisposable
{
    public const string ClientName = "openagi-windows";
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web);
    private static readonly System.Text.RegularExpressions.Regex ThreadKeyPattern =
        new(@"^(codex|claude|conductor|antigravity|paseo|coding|workbench):[A-Za-z0-9_.:-]{1,160}$", System.Text.RegularExpressions.RegexOptions.Compiled);
    private static readonly System.Text.RegularExpressions.Regex CardIdPattern =
        new(@"^[A-Za-z0-9:_.-]{1,160}$", System.Text.RegularExpressions.RegexOptions.Compiled);

    private readonly HttpClient _http;

    public HubConnection Connection { get; }

    public HubClient(HubConnection connection, HttpMessageHandler? handler = null)
    {
        Connection = connection;
        _http = CreateHttpClient(handler);
        _http.BaseAddress = connection.BaseUrl;
        _http.Timeout = Timeout.InfiniteTimeSpan; // per-request timeouts below; streams are long-lived
    }

    private static HttpClient CreateHttpClient(HttpMessageHandler? handler) =>
        handler is null ? new HttpClient(new HttpClientHandler { AllowAutoRedirect = false }) : new HttpClient(handler, disposeHandler: false);

    public static bool IsValidThreadKey(string? key) => key is not null && ThreadKeyPattern.IsMatch(key);

    // ---------- plumbing ----------

    internal HttpRequestMessage Request(HttpMethod method, string path, object? body = null)
    {
        var req = new HttpRequestMessage(method, new Uri(Connection.BaseUrl, path));
        if (!string.IsNullOrEmpty(Connection.Token))
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", Connection.Token);
        req.Headers.TryAddWithoutValidation("X-OpenAGI-Client", ClientName);
        req.Headers.TryAddWithoutValidation("X-OpenAGI-Timezone", TimeZoneInfo.Local.Id);
        if (Connection.Mode == HubAuthMode.PairedNode && Connection.NodeId is { } node)
            req.Headers.TryAddWithoutValidation("X-OpenAGI-Node-ID", node);
        if (body is not null)
            req.Content = new StringContent(JsonSerializer.Serialize(body, JsonOpts), Encoding.UTF8, "application/json");
        return req;
    }

    private async Task<JsonNode?> SendJsonAsync(HttpMethod method, string path, object? body, TimeSpan timeout, CancellationToken ct)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);
        using var req = Request(method, path, body);
        HttpResponseMessage res;
        try { res = await _http.SendAsync(req, cts.Token).ConfigureAwait(false); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        { throw new HubException(null, $"OpenAGI did not answer within {timeout.TotalSeconds:0}s."); }
        catch (HttpRequestException e)
        { throw new HubException(null, $"Can't reach OpenAGI at {Connection.BaseUrl}: {e.Message}"); }
        using (res)
        {
            var text = await res.Content.ReadAsStringAsync(cts.Token).ConfigureAwait(false);
            await EnsureOkAsync(res, text).ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(text)) return null;
            try { return JsonNode.Parse(text); }
            catch (JsonException) { throw new HubException(res.StatusCode, "OpenAGI sent a reply this app can't read."); }
        }
    }

    internal static Task EnsureOkAsync(HttpResponseMessage res, string body)
    {
        if (res.IsSuccessStatusCode) return Task.CompletedTask;
        string? message = null, code = null;
        try
        {
            var n = JsonNode.Parse(body);
            message = n.NonEmptyPublic("message") ?? n.NonEmptyPublic("error");
            code = n.NonEmptyPublic("error") ?? n.NonEmptyPublic("code");
        }
        catch (JsonException) { }
        message ??= res.StatusCode switch
        {
            HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden => "This PC isn't authorised on that OpenAGI Hub. Pair again.",
            HttpStatusCode.NotFound => "That item is no longer open (or this Hub is too old for it).",
            HttpStatusCode.Conflict => "That was already answered somewhere else.",
            HttpStatusCode.ServiceUnavailable => "The Supervisor isn't running on this Hub.",
            _ => $"OpenAGI answered {(int)res.StatusCode}.",
        };
        throw new HubException(res.StatusCode, message, code);
    }

    private static string Seg(string s) => Uri.EscapeDataString(s);

    // ---------- health ----------

    public async Task<HubHealth> GetHealthAsync(CancellationToken ct = default)
    {
        var node = await SendJsonAsync(HttpMethod.Get, "/health", null, TimeSpan.FromSeconds(5), ct).ConfigureAwait(false);
        return HubHealth.From(node, node?.ToJsonString());
    }

    // ---------- Supervisor (#general) ----------

    public async Task<SupervisorHistory> GetSupervisorMessagesAsync(int limit = 50, CancellationToken ct = default)
    {
        var node = await SendJsonAsync(HttpMethod.Get, $"/conversations/supervisor/messages?limit={Math.Clamp(limit, 1, 200)}", null, TimeSpan.FromSeconds(8), ct).ConfigureAwait(false);
        return SupervisorHistory.From(node);
    }

    /// Same payload as the Mac's buildMessagePayload: text, from, thread=supervisor, requestId.
    public static Dictionary<string, object> BuildMessagePayload(string text, string requestId, string? focusedCardId)
    {
        var payload = new Dictionary<string, object>
        {
            ["text"] = text,
            ["from"] = "windows-supervisor",
            ["thread"] = "supervisor",
            ["requestId"] = requestId,
        };
        var card = focusedCardId?.Trim();
        if (!string.IsNullOrEmpty(card) && System.Text.RegularExpressions.Regex.IsMatch(card, "^[A-Za-z0-9:_-]{1,120}$"))
            payload["focusedCardId"] = card;
        return payload;
    }

    public static string NewRequestId() => "win-" + Guid.NewGuid().ToString("D");

    public async IAsyncEnumerable<SupervisorStreamUpdate> SendSupervisorMessageAsync(
        string text, string requestId, string? focusedCardId = null, [EnumeratorCancellation] CancellationToken ct = default)
    {
        using var req = Request(HttpMethod.Post, "/message", BuildMessagePayload(text, requestId, focusedCardId));
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(TimeSpan.FromMinutes(15));
        HttpResponseMessage res;
        try { res = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token).ConfigureAwait(false); }
        catch (HttpRequestException e) { throw new HubException(null, $"Can't reach OpenAGI: {e.Message}"); }
        using (res)
        {
            if (!res.IsSuccessStatusCode)
            {
                var err = await res.Content.ReadAsStringAsync(cts.Token).ConfigureAwait(false);
                await EnsureOkAsync(res, err).ConfigureAwait(false);
            }
            var isStream = res.Content.Headers.ContentType?.MediaType?.Contains("event-stream", StringComparison.OrdinalIgnoreCase) == true;
            if (!isStream)
            {
                // A Hub without streaming answers with the legacy JSON object.
                var body = await res.Content.ReadAsStringAsync(cts.Token).ConfigureAwait(false);
                yield return new SupervisorStreamUpdate.Final(TryReplyText(body));
                yield break;
            }
            await using var stream = await res.Content.ReadAsStreamAsync(cts.Token).ConfigureAwait(false);
            await foreach (var frame in ServerSentEventParser.ReadAsync(stream, cts.Token).ConfigureAwait(false))
            {
                var update = MapStreamFrame(frame);
                if (update is null) continue;
                yield return update;
                if (update is SupervisorStreamUpdate.Final or SupervisorStreamUpdate.Failure) yield break;
            }
        }
    }

    internal static SupervisorStreamUpdate? MapStreamFrame(ServerSentEvent frame)
    {
        JsonNode? data = null;
        try { data = JsonNode.Parse(frame.Data); } catch (JsonException) { }
        return frame.Event switch
        {
            "status" => new SupervisorStreamUpdate.Status(data.NonEmptyPublic("stage") ?? "model", data.NonEmptyPublic("tool")),
            "delta" => new SupervisorStreamUpdate.Delta(data.StrPublic("text") ?? "", data.BoolPublic("reset")),
            "final" => new SupervisorStreamUpdate.Final(TryReplyText(frame.Data)),
            "failure" => new SupervisorStreamUpdate.Failure(data.NonEmptyPublic("code"), data.NonEmptyPublic("error") ?? "The Supervisor reply failed."),
            _ => null, // session, heartbeat, unknown
        };
    }

    private static string? TryReplyText(string body)
    {
        try
        {
            var n = JsonNode.Parse(body);
            return n.StrPublic("reply") ?? n.StrPublic("text") ?? n.ObjPublic("message").StrPublic("text");
        }
        catch (JsonException) { return null; }
    }

    public async Task<SupervisorQueueResult> InterruptSupervisorAsync(string requestId, CancellationToken ct = default) =>
        SupervisorQueueResult.From(await SendJsonAsync(HttpMethod.Post, "/conversations/supervisor/interrupt",
            new { requestId }, TimeSpan.FromSeconds(10), ct).ConfigureAwait(false));

    private const string SupervisorQueueRoute = "/conversations/supervisor/queue";

    public async Task<SupervisorQueueResult> EnqueueSupervisorAsync(string text, string requestId, string? focusedCardId, CancellationToken ct = default)
    {
        var body = BuildMessagePayload(text, requestId, focusedCardId);
        body["parallel"] = false;
        var result = SupervisorQueueResult.From(await SendJsonAsync(HttpMethod.Post, SupervisorQueueRoute, body,
            TimeSpan.FromSeconds(15), ct).ConfigureAwait(false));
        if (result.Queue is null) throw new HubException(null, "The Hub didn't confirm the queue change. Retry to check whether it was accepted.");
        return result;
    }

    public async Task<SupervisorQueueResult> UpdateSupervisorQueueAsync(SupervisorQueueItem item, SupervisorQueueAction action,
        string? text = null, CancellationToken ct = default)
    {
        if (!System.Text.RegularExpressions.Regex.IsMatch(item.RequestId, @"\A[A-Za-z0-9_-]{8,128}\z"))
            throw new HubException(null, "That queued message has an invalid request ID.");
        var path = $"{SupervisorQueueRoute}/{Seg(item.RequestId)}";
        var (method, route, body) = action switch
        {
            SupervisorQueueAction.Hold or SupervisorQueueAction.Release =>
                (HttpMethod.Patch, path, (object?)new { hold = action == SupervisorQueueAction.Hold, baseRevision = item.Revision }),
            SupervisorQueueAction.Edit => (HttpMethod.Patch, path, (object?)new { text, baseRevision = item.Revision }),
            SupervisorQueueAction.Remove => (HttpMethod.Delete, path + FormattableString.Invariant($"?baseRevision={item.Revision}"), null),
            SupervisorQueueAction.SendNow => (HttpMethod.Post, path + "/send-now", null),
            SupervisorQueueAction.RunInParallel => (HttpMethod.Post, path + "/run-parallel", null),
            _ => throw new ArgumentOutOfRangeException(nameof(action)),
        };
        return SupervisorQueueResult.From(await SendJsonAsync(method, route, body, TimeSpan.FromSeconds(15), ct).ConfigureAwait(false));
    }

    // ---------- Fleet / workspaces / needs-you ----------

    public async Task<FleetState> GetFleetStateAsync(CancellationToken ct = default) =>
        FleetState.From(await SendJsonAsync(HttpMethod.Get, "/fleet/api/state", null, TimeSpan.FromSeconds(20), ct).ConfigureAwait(false));

    public async Task<IReadOnlyList<HierarchyProject>> GetHierarchyAsync(int limit = 60, CancellationToken ct = default) =>
        HierarchyProject.ListFrom(await SendJsonAsync(HttpMethod.Get, $"/fleet/api/hierarchy?limit={Math.Clamp(limit, 1, 60)}", null, TimeSpan.FromSeconds(20), ct).ConfigureAwait(false));

    public async Task<AgentThreadDetail> GetThreadAsync(string threadKey, int limit = 50, CancellationToken ct = default)
    {
        if (!IsValidThreadKey(threadKey)) throw new HubException(null, "That isn't an agent session key.");
        var node = await SendJsonAsync(HttpMethod.Get, $"/fleet/api/threads/{Seg(threadKey)}?limit={Math.Clamp(limit, 1, 200)}", null, TimeSpan.FromSeconds(25), ct).ConfigureAwait(false);
        return AgentThreadDetail.From(node);
    }

    public Task SendToAgentAsync(string threadKey, string message, CancellationToken ct = default)
    {
        if (!IsValidThreadKey(threadKey)) throw new HubException(null, "That isn't an agent session key.");
        if (string.IsNullOrWhiteSpace(message)) throw new HubException(null, "Type a message first.");
        return SendJsonAsync(HttpMethod.Post, "/fleet/api/send", new { threadKey, message = message.Trim() }, TimeSpan.FromSeconds(200), ct);
    }

    public async Task<SessionSettings?> GetThreadSettingsAsync(string threadKey, CancellationToken ct = default)
    {
        if (!IsValidThreadKey(threadKey)) return null;
        return SessionSettings.From(await SendJsonAsync(HttpMethod.Get, $"/fleet/api/threads/{Seg(threadKey)}/settings", null, TimeSpan.FromSeconds(20), ct).ConfigureAwait(false));
    }

    public async Task<SessionSettings?> UpdateThreadSettingsAsync(string threadKey, string? model, string? reasoningEffort, string? targetFingerprint, CancellationToken ct = default)
    {
        if (!IsValidThreadKey(threadKey)) throw new HubException(null, "That isn't an agent session key.");
        var body = new Dictionary<string, object> { ["confirmed"] = true };
        if (!string.IsNullOrWhiteSpace(targetFingerprint)) body["targetFingerprint"] = targetFingerprint;
        if (!string.IsNullOrWhiteSpace(model)) body["model"] = model;
        if (!string.IsNullOrWhiteSpace(reasoningEffort)) body["reasoningEffort"] = reasoningEffort;
        if (body.Count == 1 || (body.Count == 2 && body.ContainsKey("targetFingerprint"))) return null;
        return SessionSettings.From(await SendJsonAsync(HttpMethod.Post, $"/fleet/api/threads/{Seg(threadKey)}/settings", body, TimeSpan.FromSeconds(30), ct).ConfigureAwait(false));
    }

    /// POST /fleet/api/cards/{id}/act — same body as the iOS fleetActCard.
    public static Dictionary<string, object> BuildCardActBody(DecisionCard card, CardAction action, bool confirmed, string? clarification, string idempotencyKey)
    {
        var body = new Dictionary<string, object> { ["op"] = action.Op, ["idempotencyKey"] = idempotencyKey };
        if (action.Value is not null) body["value"] = action.Value;
        if (confirmed) body["confirmed"] = true;
        if (!string.IsNullOrWhiteSpace(clarification)) body["clarification"] = clarification.Trim();
        if (card.Revision is not null) body["expected"] = new Dictionary<string, object> { ["revision"] = card.Revision };
        return body;
    }

    public Task ActOnCardAsync(DecisionCard card, CardAction action, bool confirmed, string? clarification = null, CancellationToken ct = default)
    {
        if (!CardIdPattern.IsMatch(card.Id)) throw new HubException(null, "That card id is malformed.");
        if (action.RequiresConfirmation && !confirmed) throw new HubException(null, "Confirm this action first.");
        var body = BuildCardActBody(card, action, confirmed, clarification, "win-" + Guid.NewGuid().ToString("N"));
        return SendJsonAsync(HttpMethod.Post, $"/fleet/api/cards/{Seg(card.Id)}/act", body, TimeSpan.FromSeconds(200), ct);
    }

    public Task AnswerQuestionAsync(string questionId, string? answer = null, string? reply = null, bool dismiss = false, CancellationToken ct = default)
    {
        object body = dismiss ? new { dismiss = true }
            : answer is not null ? new { answer }
            : reply is not null ? new { reply }
            : throw new ArgumentException("Pass an answer, a reply, or dismiss.");
        return SendJsonAsync(HttpMethod.Post, $"/fleet/api/questions/{Seg(questionId)}", body, TimeSpan.FromSeconds(200), ct);
    }

    /// POST /fleet/api/sessions/start — new coding-agent session with a model + effort
    /// (the Mac's New Session sheet defaults: gpt-6.2-sol, medium). Returns the new thread key.
    public static Dictionary<string, object> BuildStartSessionBody(string prompt, string? model, string? effort, string? workspace)
    {
        var p = prompt.Trim();
        if (p.Length is 0 or > 4000) throw new HubException(null, "Describe the task in 1-4000 characters.");
        var body = new Dictionary<string, object> { ["prompt"] = p };
        if (!string.IsNullOrWhiteSpace(model)) body["model"] = model.Trim();
        if (ModelCatalog.NormalizeEffort(effort) is { } e) body["effort"] = e;
        if (!string.IsNullOrWhiteSpace(workspace)) body["workspace"] = workspace.Trim();
        return body;
    }

    public async Task<string?> StartAgentSessionAsync(string prompt, string? model, string? effort, string? workspace = null, CancellationToken ct = default)
    {
        var node = await SendJsonAsync(HttpMethod.Post, "/fleet/api/sessions/start", BuildStartSessionBody(prompt, model, effort, workspace), TimeSpan.FromSeconds(120), ct).ConfigureAwait(false);
        return node.ObjPublic("session").NonEmptyPublic("threadKey");
    }

    // ---------- models ----------

    public async Task<ModelSettings> GetModelSettingsAsync(CancellationToken ct = default) =>
        ModelSettings.From(await SendJsonAsync(HttpMethod.Get, "/settings/models", null, TimeSpan.FromSeconds(10), ct).ConfigureAwait(false));

    public async Task<ModelSettings> SelectModelAsync(ModelOption model, CancellationToken ct = default) =>
        ModelSettings.From(await SendJsonAsync(HttpMethod.Post, "/settings/models", ModelCatalog.SelectionBody(model), TimeSpan.FromSeconds(15), ct).ConfigureAwait(false));

    // ---------- live events ----------

    /// GET /events — the Hub's broadcast stream (fleet, conversation.updated, ...).
    public async IAsyncEnumerable<ServerSentEvent> EventsAsync([EnumeratorCancellation] CancellationToken ct = default)
    {
        using var req = Request(HttpMethod.Get, "/events");
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
        using var res = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode)
            await EnsureOkAsync(res, await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false)).ConfigureAwait(false);
        await using var stream = await res.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
        await foreach (var frame in ServerSentEventParser.ReadAsync(stream, ct).ConfigureAwait(false))
            yield return frame;
    }

    // ---------- pairing ----------

    /// POST /nodes/enroll/exchange (unauthenticated; carries only the one-time code).
    public static async Task<HubConnection> PairAsync(PairingLink link, string deviceName, HttpMessageHandler? handler = null, CancellationToken ct = default)
    {
        var (nodeId, nodeToken) = PairingLink.NewNodeIdentity();
        using var http = CreateHttpClient(handler);
        http.Timeout = TimeSpan.FromSeconds(20);
        var body = new { code = link.Code, platform = "mobile", nodeId, nodeToken, name = deviceName };
        using var req = new HttpRequestMessage(HttpMethod.Post, new Uri(link.ServerUrl, "/nodes/enroll/exchange"))
        { Content = new StringContent(JsonSerializer.Serialize(body, JsonOpts), Encoding.UTF8, "application/json") };
        HttpResponseMessage res;
        try { res = await http.SendAsync(req, ct).ConfigureAwait(false); }
        catch (HttpRequestException e) { throw new HubException(null, $"Can't reach {link.ServerUrl}: {e.Message}"); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        { throw new HubException(null, "The Hub did not answer in time. Check the address and try a fresh pairing code."); }
        using (res)
        {
            var text = await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            await EnsureOkAsync(res, text).ConfigureAwait(false);
            JsonNode? n;
            try { n = JsonNode.Parse(text); }
            catch (JsonException) { throw new HubException(res.StatusCode, "The Hub sent an unreadable pairing reply."); }
            if (n is not JsonObject) throw new HubException(res.StatusCode, "The Hub sent an unreadable pairing reply.");
            var token = n.NonEmptyPublic("nodeToken") ?? nodeToken;
            var node = n.ObjPublic("node");
            return new HubConnection(link.ServerUrl, token, HubAuthMode.PairedNode, node.NonEmptyPublic("id") ?? nodeId, node.NonEmptyPublic("name") ?? deviceName);
        }
    }

    public void Dispose() => _http.Dispose();
}
