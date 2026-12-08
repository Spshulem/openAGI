namespace OpenAGI.Core.ViewModels;

/// A rendered chat bubble shared by the Supervisor and agent chat panes.
public sealed record ChatLine(string Id, string Author, string Text, string? At, bool IsMine, bool IsPending = false, bool IsError = false)
{
    public string TimeLabel => DateTimeOffset.TryParse(At, out var t) ? t.ToLocalTime().ToString("t") : "";
}
