using System.Net;
using System.Text.Json.Nodes;
using OpenAGI.Core.Hub;
using OpenAGI.Core.Models;

namespace OpenAGI.Core.Tests;

public class HubClientTests
{
    private static readonly HubConnection Owner = new(new Uri("http://127.0.0.1:43210"), "owner-token", HubAuthMode.LocalOwner);
    private static readonly HubConnection Node = new(new Uri("http://hub:43210"), "node-token", HubAuthMode.PairedNode, "mobile:windows-1");

    [Fact]
    public async Task SendsOwnerAndNodeAuthHeaders()
    {
        var fake = new FakeHub().On("GET /health", "{\"ok\":true}");
        await new HubClient(Owner, fake).GetHealthAsync();
        await new HubClient(Node, fake).GetHealthAsync();
        Assert.Equal("Bearer owner-token", fake.Requests[0].Headers["Authorization"]);
        Assert.Equal("openagi-windows", fake.Requests[0].Headers["X-OpenAGI-Client"]);
        Assert.False(fake.Requests[0].Headers.ContainsKey("X-OpenAGI-Node-ID"));
        Assert.Equal("mobile:windows-1", fake.Requests[1].Headers["X-OpenAGI-Node-ID"]);
        Assert.Equal("Bearer node-token", fake.Requests[1].Headers["Authorization"]);
    }

    [Fact]
    public async Task ReadsSupervisorHistoryLeniently()
    {
        var fake = new FakeHub().On("GET /conversations/supervisor/messages?limit=50", """
            {"thread":"supervisor","messages":[
              {"id":"m1","role":"user","text":"hi","at":"2026-12-08T10:00:00Z","sourceName":"Spencer's Mac","requestId":"mac-1"},
              {"id":"m2","role":"assistant","text":"hello","tools":[{"name":"web_search"}],"attachments":"not-an-array"},
              {"role":"assistant","text":"no id - skipped"}],
             "inFlight":[{"requestId":"r9","stage":"tool","tool":"gh"}]}
            """);
        var history = await new HubClient(Owner, fake).GetSupervisorMessagesAsync();
        Assert.Equal(2, history.Messages.Count);
        Assert.Equal("Spencer's Mac", history.Messages[0].SourceName);
        Assert.Equal(["web_search"], history.Messages[1].ToolNames);
        Assert.Equal("Running gh", history.InFlight.Single().Describe());
    }

    [Fact]
    public async Task StreamsSupervisorReplyWithMacPayload()
    {
        var sse = "event: status\ndata: {\"stage\":\"model\"}\n\nevent: heartbeat\ndata: {}\n\nevent: delta\ndata: {\"text\":\"Hel\"}\n\nevent: delta\ndata: {\"text\":\"lo\"}\n\nevent: final\ndata: {\"reply\":\"Hello\"}\n\n";
        var fake = new FakeHub().On("POST /message", sse, contentType: "text/event-stream");
        var updates = new List<SupervisorStreamUpdate>();
        await foreach (var u in new HubClient(Owner, fake).SendSupervisorMessageAsync("hey", "win-abcdefgh", "card:1")) updates.Add(u);
        Assert.Equal(4, updates.Count);
        Assert.Equal("Hello", Assert.IsType<SupervisorStreamUpdate.Final>(updates[^1]).Text);
        var body = JsonNode.Parse(fake.Requests[0].Body!)!;
        Assert.Equal("hey", (string?)body["text"]);
        Assert.Equal("supervisor", (string?)body["thread"]);
        Assert.Equal("windows-supervisor", (string?)body["from"]);
        Assert.Equal("win-abcdefgh", (string?)body["requestId"]);
        Assert.Equal("card:1", (string?)body["focusedCardId"]);
        Assert.Equal("text/event-stream", fake.Requests[0].Headers["Accept"]);
    }

    [Fact]
    public void MessagePayloadOnlyUsesNodeAllowedFields()
    {
        // A paired-node credential may only send these fields to POST /message (src/hosted-interface.js).
        var allowed = new HashSet<string> { "text", "from", "sessionId", "thread", "conversationId", "attachments", "focusedCardId", "focusedThreadKey", "requestId" };
        var payload = HubClient.BuildMessagePayload("x", HubClient.NewRequestId(), "bad id with spaces");
        Assert.All(payload.Keys, k => Assert.Contains(k, allowed));
        Assert.False(payload.ContainsKey("focusedCardId"));
        Assert.Matches("^[A-Za-z0-9_-]{8,128}$", (string)payload["requestId"]);
    }

    [Fact]
    public async Task FallsBackToLegacyJsonReply()
    {
        var fake = new FakeHub().On("POST /message", "{\"reply\":\"legacy\"}");
        var updates = new List<SupervisorStreamUpdate>();
        await foreach (var u in new HubClient(Owner, fake).SendSupervisorMessageAsync("hey", "win-abcdefgh")) updates.Add(u);
        Assert.Equal("legacy", Assert.IsType<SupervisorStreamUpdate.Final>(Assert.Single(updates)).Text);
    }

    [Fact]
    public async Task ParsesFleetStateCardsQuestionsAndThreads()
    {
        var fake = new FakeHub().On("GET /fleet/api/state", """
            {"mode":"propose","enabled":true,"running":true,
             "snapshot":{"threads":[{"key":"paseo:s.a","title":"Fix login","project":"openAGI","state":"running","health":"red","pr":{"ref":"#5","url":"https://x/5"}}]},
             "cards":[
               {"id":"card-1","needsYou":true,"decisionHeadline":"Merge #5?","decisionFact":"CI green","kindLabel":"PR ready","threadKey":"paseo:s.a","revision":"r3",
                "primaryAction":{"op":"merge","label":"Merge","recommended":true},
                "secondaryAction":{"op":"defer","label":"Later"},
                "extraActions":[{"op":"merge","label":"Merge (admin)","value":"admin","adminBypass":true},{"op":"dismiss","label":"Close","destructive":true}]},
               {"id":"card-2","needsYou":false,"headline":"FYI"},
               {"id":"card-3","headline":"Default needsYou"}],
             "questions":[{"id":"q1","title":"Which DB?","options":["Postgres","SQLite","dismiss"],"threadKey":"paseo:s.b"}],
             "lastError":{"message":"scan slow"}}
            """);
        var state = await new HubClient(Owner, fake).GetFleetStateAsync();
        Assert.Equal("red", state.Threads.Single().Health);
        Assert.Equal("OPEN", state.Threads.Single().PrState);
        Assert.Equal(["card-1", "card-3"], state.NeedsYouCards.Select(c => c.Id));
        var card = state.Cards[0];
        Assert.Equal(4, card.Actions.Count);
        Assert.True(card.Actions[0].Recommended);
        Assert.True(card.Actions.Single(a => a.Value == "admin").RequiresConfirmation);
        Assert.Equal(["Postgres", "SQLite"], state.Questions.Single().Options);
        Assert.Equal("scan slow", state.LastError);
    }

    [Fact]
    public async Task ActsOnCardWithIdempotencyAndExpectedRevision()
    {
        var fake = new FakeHub().On("POST /fleet/api/cards/card-1/act", "{\"ok\":true}");
        var card = new DecisionCard("card-1", "Merge?", null, null, null, "PR", null, null, null, null, null, null, "r3", true, false, false, [], []);
        var merge = new CardAction("merge", "Merge", "admin", false, false, true);
        var hub = new HubClient(Owner, fake);
        await Assert.ThrowsAsync<HubException>(() => hub.ActOnCardAsync(card, merge, confirmed: false));
        Assert.Empty(fake.Requests);
        await hub.ActOnCardAsync(card, merge, confirmed: true);
        var body = JsonNode.Parse(fake.Requests.Single().Body!)!;
        Assert.Equal("merge", (string?)body["op"]);
        Assert.Equal("admin", (string?)body["value"]);
        Assert.True((bool)body["confirmed"]!);
        Assert.Equal("r3", (string?)body["expected"]!["revision"]);
        Assert.Matches("^[A-Za-z0-9_.:-]{8,160}$", (string)body["idempotencyKey"]!);
    }

    [Fact]
    public async Task AnswersQuestions()
    {
        var fake = new FakeHub().On("POST /fleet/api/questions/q1", "{\"ok\":true}");
        var hub = new HubClient(Owner, fake);
        await hub.AnswerQuestionAsync("q1", answer: "Postgres");
        await hub.AnswerQuestionAsync("q1", reply: "use sqlite for tests");
        await hub.AnswerQuestionAsync("q1", dismiss: true);
        Assert.Equal("{\"answer\":\"Postgres\"}", fake.Requests[0].Body);
        Assert.Equal("{\"reply\":\"use sqlite for tests\"}", fake.Requests[1].Body);
        Assert.Equal("{\"dismiss\":true}", fake.Requests[2].Body);
    }

    [Fact]
    public async Task EncodesThreadKeysAndReadsTranscript()
    {
        var fake = new FakeHub().On("GET /fleet/api/threads/paseo%3Aserver.agent", """
            {"thread":{"key":"paseo:server.agent","conversation":{"messages":[{"id":"1","role":"user","text":"go"},{"id":"2","role":"assistant","text":"done","actor":"Codex"}],"hasOlder":true}}}
            """);
        var detail = await new HubClient(Owner, fake).GetThreadAsync("paseo:server.agent", 60);
        Assert.Equal("/fleet/api/threads/paseo%3Aserver.agent?limit=60", fake.Requests[0].PathAndQuery);
        Assert.Equal(2, detail.Messages.Count);
        Assert.True(detail.Messages[0].IsOwner);
        Assert.True(detail.HasOlder);
    }

    [Fact]
    public async Task RejectsArbitraryThreadKeys()
    {
        var hub = new HubClient(Owner, new FakeHub());
        await Assert.ThrowsAsync<HubException>(() => hub.GetThreadAsync("../../admin"));
        await Assert.ThrowsAsync<HubException>(() => hub.SendToAgentAsync("paseo:x/../y", "hi"));
        Assert.True(HubClient.IsValidThreadKey("coding:abc-123"));
        Assert.True(HubClient.IsValidThreadKey("workbench:proj:1"));
        Assert.False(HubClient.IsValidThreadKey("unknown:abc"));
    }

    [Fact]
    public async Task SendsToAgent()
    {
        var fake = new FakeHub().On("POST /fleet/api/send", "{\"delivery\":{\"status\":\"sent\"}}");
        await new HubClient(Owner, fake).SendToAgentAsync("codex:abc", "  ship it  ");
        Assert.Equal("{\"threadKey\":\"codex:abc\",\"message\":\"ship it\"}", fake.Requests[0].Body);
    }

    [Fact]
    public async Task UpdatesSessionSettingsWithConfirmation()
    {
        var fake = new FakeHub()
            .On("GET /fleet/api/threads/paseo%3As.a/settings", """
                {"settings":{"targetFingerprint":"fp1","current":{"model":"gpt-6.2-sol","reasoningEffort":"medium"},
                 "supported":{"model":[{"id":"gpt-6.2-sol"},{"id":"claude-opus-5-5"}],"reasoningEffort":[{"id":"low"},{"id":"medium"},{"id":"high"}]}}}
                """)
            .On("POST /fleet/api/threads/paseo%3As.a/settings", """{"settings":{"current":{"model":"claude-opus-5-5","reasoningEffort":"high"}}}""");
        var hub = new HubClient(Owner, fake);
        var s = await hub.GetThreadSettingsAsync("paseo:s.a");
        Assert.Equal(["gpt-6.2-sol", "claude-opus-5-5"], s!.ModelOptions);
        Assert.Equal(["low", "medium", "high"], s.EffortOptions);
        var updated = await hub.UpdateThreadSettingsAsync("paseo:s.a", "claude-opus-5-5", "high", s.TargetFingerprint);
        Assert.Equal("high", updated!.ReasoningEffort);
        var body = JsonNode.Parse(fake.Requests[1].Body!)!;
        Assert.True((bool)body["confirmed"]!);
        Assert.Equal("fp1", (string?)body["targetFingerprint"]);
    }

    [Theory]
    [InlineData("gpt-6.2-sol", "openai", "openaiModel")]
    [InlineData("claude-sonnet-5-5", "anthropic", "anthropicModel")]
    [InlineData("claude-opus-5-5", "anthropic", "anthropicModel")]
    public async Task SelectsSupervisorModel(string id, string preference, string field)
    {
        var fake = new FakeHub().On("POST /settings/models", $"{{\"preference\":\"{preference}\",\"active\":{{\"provider\":\"{preference}\",\"model\":\"{id}\"}}}}");
        var result = await new HubClient(Owner, fake).SelectModelAsync(ModelCatalog.Find(id)!);
        var body = JsonNode.Parse(fake.Requests[0].Body!)!;
        Assert.Equal(preference, (string?)body["preference"]);
        Assert.Equal(id, (string?)body[field]);
        Assert.Equal(id, result.ActiveModel);
    }

    [Fact]
    public async Task StartsAgentSessionWithMediumEffortByDefault()
    {
        var fake = new FakeHub().On("POST /fleet/api/sessions/start", "{\"session\":{\"threadKey\":\"paseo:new\"}}");
        var key = await new HubClient(Owner, fake).StartAgentSessionAsync("Build the Windows app", "gpt-6.2-sol", ModelCatalog.DefaultEffort);
        Assert.Equal("paseo:new", key);
        var body = JsonNode.Parse(fake.Requests[0].Body!)!;
        Assert.Equal("medium", (string?)body["effort"]);
        Assert.Equal("gpt-6.2-sol", (string?)body["model"]);
    }

    [Fact]
    public async Task PairsWithEnrollmentExchange()
    {
        var fake = new FakeHub().On("POST /nodes/enroll/exchange", """{"node":{"id":"mobile:windows-x","name":"PC","platform":"mobile"},"nodeToken":"tok"}""");
        var conn = await HubClient.PairAsync(new PairingLink(new Uri("http://hub:43210"), "123456"), "PC", fake);
        Assert.Equal(HubAuthMode.PairedNode, conn.Mode);
        Assert.Equal("mobile:windows-x", conn.NodeId);
        var body = JsonNode.Parse(fake.Requests[0].Body!)!.AsObject();
        Assert.Equal(["code", "platform", "nodeId", "nodeToken", "name"], body.Select(kv => kv.Key));
        Assert.Equal("mobile", (string?)body["platform"]);
        Assert.False(fake.Requests[0].Headers.ContainsKey("Authorization"));
    }

    [Theory]
    [InlineData(HttpStatusCode.Unauthorized, true, false)]
    [InlineData(HttpStatusCode.Conflict, false, true)]
    public async Task MapsHubErrors(HttpStatusCode status, bool unauthorized, bool conflict)
    {
        var fake = new FakeHub().On("GET /fleet/api/state", "{\"error\":\"x\",\"message\":\"Nope\"}", status);
        var e = await Assert.ThrowsAsync<HubException>(() => new HubClient(Owner, fake).GetFleetStateAsync());
        Assert.Equal(unauthorized, e.IsUnauthorized);
        Assert.Equal(conflict, e.IsConflict);
        Assert.Equal("Nope", e.Message);
    }
}
