using System.Collections.ObjectModel;
using OpenAGI.Core.Hub;
using OpenAGI.Core.Models;

namespace OpenAGI.Core.ViewModels;

/// One decision-card choice the UI renders as a button.
public sealed record DecisionChoice(string Label, bool Recommended, bool Destructive, bool NeedsConfirmation, CardAction? Action, string? Answer);

/// A #needs-you item: either a Supervisor card (acted on via /fleet/api/cards/{id}/act)
/// or an open question (answered via /fleet/api/questions/{id}).
public sealed record DecisionItem(
    string Id, string Headline, string? Detail, string KindLabel, string? Project, string? ThreadKey,
    bool Risky, bool CanReply, IReadOnlyList<DecisionChoice> Choices, IReadOnlyList<string> SuggestedReplies,
    DecisionCard? Card, FleetQuestion? Question)
{
    public string ProjectLabel => Project is { Length: > 0 } p ? "#" + p : "#general";
}

/// Thrown into the UI when a choice needs an explicit owner confirmation.
public delegate Task<bool> ConfirmAsync(string title, string message);

public sealed class NeedsYouViewModel(Func<IHubClient?> client) : ObservableObject
{
    private string? _error;
    private string? _busyId;

    public ObservableCollection<DecisionItem> Items { get; } = [];
    public string? Error { get => _error; set => Set(ref _error, value); }
    public string? BusyId { get => _busyId; private set => Set(ref _busyId, value); }
    public int Count => Items.Count;

    /// Set by the UI so destructive / admin-bypass choices are confirmed first.
    public ConfirmAsync? Confirm { get; set; }

    public static IReadOnlyList<DecisionItem> Build(FleetState state)
    {
        var items = new List<DecisionItem>();
        var cardQuestionIds = new HashSet<string>();
        foreach (var c in state.NeedsYouCards)
        {
            if (c.QuestionId is { } qid) cardQuestionIds.Add(qid);
            var choices = c.Actions.Select(a => new DecisionChoice(a.Label, a.Recommended, a.Destructive, a.RequiresConfirmation, a, null)).ToList();
            var detail = string.Join("\n\n", new[] { c.Fact, c.Summary, c.Recommendation is { } r ? "Recommended: " + r : null }.OfType<string>());
            items.Add(new DecisionItem(c.Id, c.Headline, detail.Length == 0 ? null : detail, c.KindLabel, c.Project, c.ThreadKey,
                c.Risky, c.CanReply, choices, c.SuggestedReplies, c, null));
        }
        foreach (var q in state.Questions.Where(q => q.NeedsYou && !cardQuestionIds.Contains(q.Id)))
        {
            var choices = q.Options.Select((o, i) => new DecisionChoice(o, i == 0, false, false, null, o)).ToList();
            items.Add(new DecisionItem("q:" + q.Id, q.Title, q.Body, q.Kind is { Length: > 0 } k ? k : "Question", q.Project,
                q.ThreadKey, false, q.CanReply, choices, [], null, q));
        }
        return items;
    }

    public void Apply(FleetState state)
    {
        var next = Build(state);
        if (Items.Count == next.Count && Items.Zip(next).All(pair => DecisionKeyEquals(pair.First, pair.Second)))
            return;
        Items.SyncTo(next, keySelector: d => d.Id, contentEquals: DecisionKeyEquals);
        OnPropertyChanged(nameof(Count));
    }

    private static bool DecisionKeyEquals(DecisionItem a, DecisionItem b) =>
        a.Id == b.Id
        && a.Headline == b.Headline
        && a.Detail == b.Detail
        && a.KindLabel == b.KindLabel
        && a.Project == b.Project
        && a.ThreadKey == b.ThreadKey
        && a.Risky == b.Risky
        && a.CanReply == b.CanReply
        && a.Card?.Id == b.Card?.Id
        && a.Card?.Revision == b.Card?.Revision
        && a.Card?.QuestionId == b.Card?.QuestionId
        && a.Card?.PrRef == b.Card?.PrRef
        && a.Card?.PrUrl == b.Card?.PrUrl
        && a.Question?.Id == b.Question?.Id
        && a.Choices.SequenceEqual(b.Choices)
        && a.SuggestedReplies.SequenceEqual(b.SuggestedReplies);

    /// Returns true when the Hub accepted the choice.
    public async Task<bool> ChooseAsync(DecisionItem item, DecisionChoice choice)
    {
        if (client() is not { } hub || BusyId is not null) return false;
        BusyId = item.Id;
        Error = null;
        try
        {
            if (!await ConfirmChoiceAsync(item, choice) || !ReferenceEquals(client(), hub)) return false;
            if (item.Card is { } card && choice.Action is { } action)
                await hub.ActOnCardAsync(card, action, confirmed: choice.NeedsConfirmation);
            else if (item.Question is { } q && choice.Answer is { } answer)
                await hub.AnswerQuestionAsync(q.Id, answer: answer);
            else return false;
            if (!ReferenceEquals(client(), hub)) return false;
            RemoveLocally(item);
            return true;
        }
        catch (HubException e)
        {
            Error = e.IsConflict ? "That decision changed or was answered elsewhere. Refresh to see the latest." : e.Message;
            return false;
        }
        finally { BusyId = null; }
    }

    public async Task<bool> ReplyAsync(DecisionItem item, string text)
    {
        if (client() is not { } hub || BusyId is not null || !item.CanReply || string.IsNullOrWhiteSpace(text)) return false;
        BusyId = item.Id;
        Error = null;
        try
        {
            if (item.Question is { } q) await hub.AnswerQuestionAsync(q.Id, reply: text.Trim());
            else if (item.Card is { } card)
            {
                if (card.QuestionId is { } qid) await hub.AnswerQuestionAsync(qid, reply: text.Trim());
                else await hub.ActOnCardAsync(card, new CardAction("reply", "Reply", text.Trim(), false, false, false), false, text.Trim());
            }
            RemoveLocally(item);
            return true;
        }
        catch (HubException e) { Error = e.Message; return false; }
        finally { BusyId = null; }
    }

    public async Task<bool> DismissAsync(DecisionItem item)
    {
        // Match the advertised action so the shortcut can't skip its confirmation.
        if (item.Card is { } card)
        {
            var action = card.Actions.FirstOrDefault(a => a.Op == "dismiss")
                ?? new CardAction("dismiss", "Dismiss", "dismiss", true, false, false);
            return await ChooseAsync(item, new DecisionChoice(action.Label, false, action.Destructive, action.RequiresConfirmation, action, null));
        }
        if (client() is not { } hub || BusyId is not null || item.Question is not { } q) return false;
        BusyId = item.Id;
        Error = null;
        try
        {
            if (Confirm is null || !await Confirm("Dismiss question", $"Close \"{item.Headline}\" without responding?")
                || !ReferenceEquals(client(), hub)) return false;
            await hub.AnswerQuestionAsync(q.Id, dismiss: true);
            if (!ReferenceEquals(client(), hub)) return false;
            RemoveLocally(item);
            return true;
        }
        catch (HubException e) { Error = e.Message; return false; }
        finally { BusyId = null; }
    }

    private Task<bool> ConfirmChoiceAsync(DecisionItem item, DecisionChoice choice) =>
        !choice.NeedsConfirmation ? Task.FromResult(true)
        : Confirm?.Invoke(choice.Label,
            $"\"{item.Headline}\"\n\nThis choice is marked {(choice.Destructive ? "destructive" : "as skipping a required review")}. Continue?")
            ?? Task.FromResult(false);

    private void RemoveLocally(DecisionItem item)
    {
        Items.Remove(item);
        OnPropertyChanged(nameof(Count));
    }
}
