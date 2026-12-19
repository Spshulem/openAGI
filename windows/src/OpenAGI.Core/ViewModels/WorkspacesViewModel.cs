using System.Collections.ObjectModel;
using OpenAGI.Core.Models;
using OpenAGI.Core.Workspaces;

namespace OpenAGI.Core.ViewModels;

/// A flattened sidebar row (bucket header, project header, theme header or session)
/// — a flat list keeps the WinUI ListView virtualised and simple to template.
public sealed record SidebarRow(SidebarRowKind Kind, string Id, string Title, int Count, int Depth, SessionBrief? Session = null, WorkspaceStatusBucket? Bucket = null)
{
    public bool IsSession => Kind == SidebarRowKind.Session;
    public string CountLabel => Count > 0 ? Count.ToString() : "";
}

public enum SidebarRowKind { Bucket, Project, Theme, Session, Empty }

public sealed class WorkspacesViewModel : ObservableObject
{
    private IReadOnlyList<BucketGroup> _groups = [];
    private readonly HashSet<WorkspaceStatusBucket> _collapsed = [WorkspaceStatusBucket.Done];
    private string _filter = "";

    public ObservableCollection<SidebarRow> Rows { get; } = [];
    public IReadOnlyList<BucketGroup> Groups => _groups;

    public string Filter
    {
        get => _filter;
        set { if (Set(ref _filter, value)) Rebuild(); }
    }

    public void Apply(FleetState state, IReadOnlyList<HierarchyProject> hierarchy)
    {
        var now = DateTimeOffset.UtcNow;
        var briefs = WorkspaceGrouping.SessionBriefs(state.Threads, hierarchy);
        var (open, ready, failed) = WorkspaceGrouping.KeySets(state, now: now);
        var pinned = hierarchy.Where(p => p.Pinned).Select(p => p.Name).ToHashSet();
        _groups = WorkspaceGrouping.StatusBucketGroups(briefs, open, ready, failed, pinnedProjects: pinned, authoritativeNeedsYou: true, now: now);
        OnPropertyChanged(nameof(Groups));
        Rebuild();
    }

    public void Toggle(WorkspaceStatusBucket bucket)
    {
        if (!_collapsed.Remove(bucket)) _collapsed.Add(bucket);
        Rebuild();
    }

    public bool IsCollapsed(WorkspaceStatusBucket bucket) => _collapsed.Contains(bucket);

    public static IReadOnlyList<SidebarRow> Flatten(IReadOnlyList<BucketGroup> groups, ISet<WorkspaceStatusBucket> collapsed, string filter)
    {
        var rows = new List<SidebarRow>();
        var f = filter.Trim();
        bool Match(SessionBrief s) => f.Length == 0 ||
            s.Title.Contains(f, StringComparison.OrdinalIgnoreCase) || s.Project.Contains(f, StringComparison.OrdinalIgnoreCase);
        foreach (var g in groups)
        {
            var projects = g.Projects
                .Select(p => (p, themes: p.Themes.Select(t => (t, sessions: t.Sessions.Where(Match).ToList())).Where(x => x.sessions.Count > 0).ToList()))
                .Where(x => x.themes.Count > 0).ToList();
            var count = projects.Sum(x => x.themes.Sum(t => t.sessions.Count));
            rows.Add(new SidebarRow(SidebarRowKind.Bucket, g.Id, g.Title, count, 0, Bucket: g.Bucket));
            if (collapsed.Contains(g.Bucket)) continue;
            if (projects.Count == 0)
            {
                rows.Add(new SidebarRow(SidebarRowKind.Empty, g.Id + ":empty", "None right now", 0, 1));
                continue;
            }
            foreach (var (p, themes) in projects)
            {
                rows.Add(new SidebarRow(SidebarRowKind.Project, p.Id, p.Project, themes.Sum(t => t.sessions.Count), 1));
                foreach (var (t, sessions) in themes)
                {
                    if (t.Name is { } name) rows.Add(new SidebarRow(SidebarRowKind.Theme, t.Id, name, sessions.Count, 2));
                    foreach (var s in sessions)
                        rows.Add(new SidebarRow(SidebarRowKind.Session, $"{g.Id}:{s.Id}", s.Title, 0, t.Name is null ? 2 : 3, s, g.Bucket));
                }
            }
        }
        return rows;
    }

    private void Rebuild() => Rows.SyncTo(Flatten(_groups, _collapsed, _filter));
}
