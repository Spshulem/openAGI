using System.Runtime.CompilerServices;
using System.Text;

namespace OpenAGI.Core.Hub;

/// One parsed Server-Sent Events frame (`event:` name + joined `data:` lines).
public sealed record ServerSentEvent(string Event, string Data, string? Id = null);

/// Incremental SSE parser following the WHATWG event-stream rules the Hub
/// emits from POST /message and GET /events (same contract as the Mac
/// ServerSentEventParser.swift).
public sealed class ServerSentEventParser
{
    private string _event = "";
    private readonly StringBuilder _data = new();
    private bool _hasData;
    private string? _id;

    /// Feed one line (without its line terminator). Returns a frame when the
    /// line is the blank line that dispatches it, otherwise null.
    public ServerSentEvent? Feed(string line)
    {
        if (line.Length == 0)
        {
            if (!_hasData && _event.Length == 0) return null;
            var frame = new ServerSentEvent(_event.Length == 0 ? "message" : _event, _data.ToString(), _id);
            _event = "";
            _data.Clear();
            _hasData = false;
            return frame;
        }
        if (line[0] == ':') return null; // comment / keep-alive
        var colon = line.IndexOf(':');
        var field = colon < 0 ? line : line[..colon];
        var value = colon < 0 ? "" : line[(colon + 1)..];
        if (value.StartsWith(' ')) value = value[1..];
        switch (field)
        {
            case "event": _event = value; break;
            case "data":
                if (_hasData) _data.Append('\n');
                _data.Append(value);
                _hasData = true;
                break;
            case "id": _id = value; break;
        }
        return null;
    }

    /// Reads frames from a stream until it ends or the token is cancelled.
    public static async IAsyncEnumerable<ServerSentEvent> ReadAsync(
        Stream stream, [EnumeratorCancellation] CancellationToken ct = default)
    {
        var parser = new ServerSentEventParser();
        using var reader = new StreamReader(stream, Encoding.UTF8);
        while (!ct.IsCancellationRequested)
        {
            var line = await reader.ReadLineAsync(ct).ConfigureAwait(false);
            if (line is null)
            {
                var tail = parser.Feed("");
                if (tail is not null) yield return tail;
                yield break;
            }
            var frame = parser.Feed(line);
            if (frame is not null) yield return frame;
        }
    }
}
