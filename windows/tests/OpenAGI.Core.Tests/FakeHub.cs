using System.Net;
using System.Text;

namespace OpenAGI.Core.Tests;

/// Records requests and answers from a route table: "METHOD /path" → (status, body, contentType).
public sealed class FakeHub : HttpMessageHandler
{
    public sealed record Seen(HttpMethod Method, string PathAndQuery, string? Body, IReadOnlyDictionary<string, string> Headers);

    public List<Seen> Requests { get; } = [];
    public Dictionary<string, Func<Seen, (HttpStatusCode Status, string Body, string ContentType)>> Routes { get; } = new();

    public FakeHub On(string route, string json, HttpStatusCode status = HttpStatusCode.OK, string contentType = "application/json")
    {
        Routes[route] = _ => (status, json, contentType);
        return this;
    }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var body = request.Content is null ? null : await request.Content.ReadAsStringAsync(ct);
        var headers = request.Headers.ToDictionary(h => h.Key, h => string.Join(",", h.Value), StringComparer.OrdinalIgnoreCase);
        var seen = new Seen(request.Method, request.RequestUri!.PathAndQuery, body, headers);
        Requests.Add(seen);
        var path = request.RequestUri!.AbsolutePath;
        var key = Routes.Keys.FirstOrDefault(k => k == $"{request.Method} {request.RequestUri.PathAndQuery}")
                  ?? Routes.Keys.FirstOrDefault(k => k == $"{request.Method} {path}");
        if (key is null) return new HttpResponseMessage(HttpStatusCode.NotFound) { Content = new StringContent("{\"error\":\"not_found\"}") };
        var (status, text, type) = Routes[key](seen);
        return new HttpResponseMessage(status) { Content = new StringContent(text, Encoding.UTF8, type) };
    }
}
