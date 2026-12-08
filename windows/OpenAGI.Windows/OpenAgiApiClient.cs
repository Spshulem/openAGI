using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;

namespace OpenAGI.Windows;

public sealed class OpenAgiApiClient
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private readonly HttpClient _http;
    private string? _token;

    public Uri BaseUri { get; private set; } = new("http://127.0.0.1:43210/");

    public OpenAgiApiClient(HttpClient? http = null)
    {
        _http = http ?? new HttpClient { Timeout = TimeSpan.FromSeconds(15) };
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("OpenAGI.Windows/0.1");
        _http.DefaultRequestHeaders.TryAddWithoutValidation("X-OpenAGI-Client", "openagi-windows");
    }

    public void Configure(string baseUrl, string? token)
    {
        if (!Uri.TryCreate(baseUrl.Trim().TrimEnd('/') + "/", UriKind.Absolute, out var uri)
            || uri.Scheme is not ("http" or "https"))
            throw new ArgumentException("Use an http:// or https:// hub URL.", nameof(baseUrl));
        BaseUri = uri;
        _token = string.IsNullOrWhiteSpace(token) ? null : token.Trim();
    }

    public async Task<HealthEnvelope> GetHealthAsync(CancellationToken cancellationToken = default)
        => await GetAsync<HealthEnvelope>("health", cancellationToken);

    public Task<SupervisorState> GetSupervisorStateAsync(CancellationToken cancellationToken = default)
        => GetAsync<SupervisorState>("fleet/api/state", cancellationToken);

    public Task<IReadOnlyList<SessionSummary>> GetSessionsAsync(CancellationToken cancellationToken = default)
        => GetAsync<IReadOnlyList<SessionSummary>>("sessions", cancellationToken);

    public Task<Session> GetSessionAsync(string id, CancellationToken cancellationToken = default)
        => GetAsync<Session>($"sessions/{Uri.EscapeDataString(id)}", cancellationToken);

    private async Task<T> GetAsync<T>(string path, CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(BaseUri, path));
        AddAuth(request);
        using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        var body = await response.Content.ReadAsStringAsync(cancellationToken);
        if (!response.IsSuccessStatusCode)
            throw new HttpRequestException($"Hub returned {(int)response.StatusCode}: {ExtractError(body)}");
        return JsonSerializer.Deserialize<T>(body, JsonOptions)
            ?? throw new InvalidOperationException($"Hub returned an empty {path} response.");
    }

    private void AddAuth(HttpRequestMessage request)
    {
        if (!string.IsNullOrEmpty(_token))
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _token);
    }

    private static string ExtractError(string body)
    {
        try { return JsonDocument.Parse(body).RootElement.GetProperty("error").GetString() ?? "request failed"; }
        catch { return "request failed"; }
    }
}
