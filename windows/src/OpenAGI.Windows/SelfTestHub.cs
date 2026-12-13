using System.Net;
using System.Text;
using System.Text.Json;

namespace OpenAGI.Windows;

/// Canned Hub responses for `--self-test` (CI smoke run on windows-latest).
internal sealed class SelfTestHub : HttpMessageHandler
{
    public bool SawMessagePost { get; private set; }
    public bool FirstRun { get; set; } = true;
    public bool Busy { get; set; }
    private int _revision;
    private string? _requestId;
    private string? _text;
    private const string Queue = "/conversations/supervisor/queue";

    private object Snapshot() => new
    {
        revision = _revision,
        items = _requestId is null ? Array.Empty<object>() : new object[]
        {
            new { requestId = _requestId, text = _text, state = "queued", revision = _revision }
        }
    };

    private string History() => JsonSerializer.Serialize(new
    {
        messages = new object[]
        {
            new { id = "m1", role = "user", text = "What's running?", sourceName = "Spencer's Mac", at = "2026-12-08T09:00:00Z" },
            new { id = "m2", role = "assistant", text = "Two agents are working on openAGI; one needs you.", at = "2026-12-08T09:00:05Z" }
        },
        inFlight = Busy ? new object[] { new { requestId = "other-device-01", stage = "model" } } : Array.Empty<object>(),
        queue = Snapshot()
    });

    private async Task<HttpResponseMessage> QueueAsync(HttpRequestMessage request, CancellationToken ct)
    {
        if (request.Method == HttpMethod.Delete)
        {
            _requestId = null;
            _text = null;
        }
        else
        {
            using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            if (request.Method == HttpMethod.Post) _requestId = body.RootElement.GetProperty("requestId").GetString();
            _text = body.RootElement.GetProperty("text").GetString();
        }
        _revision++;
        return new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(JsonSerializer.Serialize(new { queue = Snapshot() }), Encoding.UTF8, "application/json")
        };
    }

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var path = request.RequestUri!.AbsolutePath;
        var method = request.Method.Method;
        if ((method == "POST" && path == Queue) || ((method == "PATCH" || method == "DELETE") && path == $"{Queue}/{_requestId}"))
            return QueueAsync(request, ct);
        (string body, string type) = (method, path) switch
        {
            ("GET", "/health") => (JsonSerializer.Serialize(new { ok = true, firstRun = FirstRun }), "application/json"),
            ("GET", "/conversations/supervisor/messages") => (History(), "application/json"),
            ("POST", "/message") => Stream(),
            ("GET", "/fleet/api/state") => ("""
                {"mode":"propose","enabled":true,"running":true,
                 "snapshot":{"threads":[
                   {"key":"paseo:local.win","title":"Build native Windows app","project":"openAGI","state":"running","lastActivityAt":"2026-12-08T09:01:00Z"},
                   {"key":"paseo:local.pr","title":"Fix pairing copy","project":"openAGI","state":"idle","pr":{"ref":"#570","url":"https://github.com/Spshulem/openAGI/pull/570","state":"OPEN"}},
                   {"key":"codex:3f2b1c4d-1111-2222-3333-444455556666","title":"Scratch","state":"needs-human","cwd":"/home/dev/3f2b1c4d-1111-2222-3333-444455556666"}]},
                 "cards":[{"id":"card-1","needsYou":true,"decisionHeadline":"Merge #570?","decisionFact":"CI is green and review approved.","kindLabel":"Ready to merge",
                   "project":"openAGI","threadKey":"paseo:local.pr","primaryAction":{"op":"merge","label":"Merge","recommended":true},
                   "secondaryAction":{"op":"defer","label":"Later"},"extraActions":[{"op":"dismiss","label":"Close PR","destructive":true}]}],
                 "questions":[{"id":"q-1","title":"Use SQLite for the local cache?","options":["Yes","No"],"threadKey":"paseo:local.win","canReply":true}]}
                """, "application/json"),
            ("GET", "/fleet/api/hierarchy") => ("""{"projects":[{"name":"openAGI","pinned":true,"themes":[]}]}""", "application/json"),
            ("GET", "/settings/models") => ("""{"preference":"openai","active":{"provider":"openai","model":"gpt-6.2-sol"}}""", "application/json"),
            ("GET", var p) when p.StartsWith("/fleet/api/threads/", StringComparison.Ordinal) && p.EndsWith("/settings", StringComparison.Ordinal) =>
                ("""{"settings":{"targetFingerprint":"fp","current":{"model":"gpt-6.2-sol","reasoningEffort":"medium"},"supported":{"model":[{"id":"gpt-6.2-sol"},{"id":"claude-opus-5-5"}],"reasoningEffort":[{"id":"low"},{"id":"medium"},{"id":"high"}]}}}""", "application/json"),
            ("GET", var p) when p.StartsWith("/fleet/api/threads/", StringComparison.Ordinal) => ("""
                {"thread":{"key":"paseo:local.win","conversation":{"messages":[
                  {"id":"a1","role":"user","text":"Scaffold the WinUI 3 client."},
                  {"id":"a2","role":"assistant","text":"Done: Core library, tests and CI are in place.","actor":"Claude"}]}}}
                """, "application/json"),
            ("GET", "/events") => (": ping\n\n", "text/event-stream"),
            _ => ("""{"error":"not_found"}""", "application/json"),
        };
        var status = body.Contains("\"not_found\"", StringComparison.Ordinal) ? HttpStatusCode.NotFound : HttpStatusCode.OK;
        return Task.FromResult(new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, type) });
    }

    private (string, string) Stream()
    {
        SawMessagePost = true;
        return ("event: status\ndata: {\"stage\":\"model\"}\n\nevent: delta\ndata: {\"text\":\"All good.\"}\n\nevent: final\ndata: {\"reply\":\"All good.\"}\n\n", "text/event-stream");
    }
}
