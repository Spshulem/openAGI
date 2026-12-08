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
        Items.SyncTo(Build(state));
        OnPropertyChanged(nameof(Count));
    }

    /// Returns true when the Hub accepted the choice.
    public async Task<bool> ChooseAsync(DecisionItem item, DecisionChoice choice)
    {
        if (client() is not { } hub || BusyId is not null) return false;
        if (choice.NeedsConfirmation)
        {
            var ok = Confirm is not null && await Confirm(choice.Label,
                $"\"{item.Headline}\"\n\nThis choice is marked {(choice.Destructive ? "destructive" : "as skipping a required review")}. Continue?");
            if (!ok) return false;
        }
        BusyId = item.Id;
        Error = null;
        try
        {
            if (item.Card is { } card && choice.Action is { } action)
                await hub.ActOnCardAsync(card, action, confirmed: choice.NeedsConfirmation);
            else if (item.Question is { } q && choice.Answer is { } answer)
                await hub.AnswerQuestionAsync(q.Id, answer: answer);
            else return false;
            RemoveLocally(item);
            return true;
        }
        catch (HubException e)
        {
            Error = e.IsConflict ? "That decision changed or was answered elsewhere — refreshed." : e.Message;
            return false;
        }
        finally { BusyId = null; }
    }

    public async Task<bool> ReplyAsync(DecisionItem item, string text)
    {
        if (client() is not { } hub || string.IsNullOrWhiteSpace(text)) return false;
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
        if (client() is not { } hub) return false;
        BusyId = item.Id;
        try
        {
            if (item.Question is { } q) await hub.AnswerQuestionAsync(q.Id, dismiss: true);
            else if (item.Card is { } card) await hub.ActOnCardAsync(card, new CardAction("dismiss", "Dismiss", null, false, false, false), false);
            RemoveLocally(item);
            return true;
        }
        catch (HubException e) { Error = e.Message; return false; }
        finally { BusyId = null; }
    }

    private void RemoveLocally(DecisionItem item)
    {
        Items.Remove(item);
        OnPropertyChanged(nameof(Count));
    }
}
