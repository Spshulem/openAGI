using System.Net;
using System.Text;

namespace OpenAGI.Windows;

/// Canned Hub responses for `--self-test` (CI smoke run on windows-latest).
internal sealed class SelfTestHub : HttpMessageHandler
{
    public bool SawMessagePost { get; private set; }

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var path = request.RequestUri!.AbsolutePath;
        var method = request.Method.Method;
        (string body, string type) = (method, path) switch
        {
            ("GET", "/health") => ("""{"ok":true}""", "application/json"),
            ("GET", "/conversations/supervisor/messages") => ("""
                {"messages":[{"id":"m1","role":"user","text":"What's running?","sourceName":"Spencer's Mac","at":"2026-12-08T09:00:00Z"},
                             {"id":"m2","role":"assistant","text":"Two agents are working on openAGI; one needs you.","at":"2026-12-08T09:00:05Z"}]}
                """, "application/json"),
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
