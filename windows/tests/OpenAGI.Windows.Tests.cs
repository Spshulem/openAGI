using System.Net;
using System.Net.Http.Json;
using OpenAGI.Windows;
using Xunit;

namespace OpenAGI.Windows.Tests;

public sealed class SecureTokenStoreTests
{
    [Fact]
    public void ProtectsTokenAndRoundTripsForCurrentUser()
    {
        var path = Path.Combine(Path.GetTempPath(), "openagi-token-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new SecureTokenStore(path);
            store.Save("secret-token");
            Assert.Equal("secret-token", store.Load());
            Assert.NotEqual("secret-token", Convert.ToBase64String(File.ReadAllBytes(path)));
        }
        finally { try { File.Delete(path); } catch { } }
    }
}

public sealed class OpenAgiApiClientTests
{
    [Fact]
    public async Task SendsBearerTokenAndLoadsHealthAndSessions()
    {
        var handler = new RecordingHandler();
        var api = new OpenAgiApiClient(new HttpClient(handler));
        api.Configure("http://hub.test", "token-123");
        var health = await api.GetHealthAsync();
        var sessions = await api.GetSessionsAsync();
        Assert.True(health.Ok);
        Assert.Single(sessions);
        Assert.Equal("Bearer token-123", handler.Authorization);
        Assert.Equal("/sessions", handler.Paths[1]);
    }

    private sealed class RecordingHandler : HttpMessageHandler
    {
        public string? Authorization { get; private set; }
        public List<string> Paths { get; } = new();
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Authorization = request.Headers.Authorization?.ToString();
            Paths.Add(request.RequestUri!.AbsolutePath);
            var body = request.RequestUri.AbsolutePath == "/health"
                ? "{\"ok\":true,\"firstRun\":false,\"status\":{\"agentHost\":{\"provider\":\"fixture\",\"providerConfigured\":true,\"sessions\":1}}}"
                : "[{\"id\":\"session-1\",\"lastMessage\":\"hello\",\"updatedAt\":\"2026-12-08T00:00:00Z\"}]";
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body) });
        }
    }
}
