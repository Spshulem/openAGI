using OpenAGI.Core.Models;

namespace OpenAGI.Core.Workspaces;

/// The five Paseo-style status buckets, in sidebar order.
public enum WorkspaceStatusBucket { NeedsInput, Failed, ReadyToReview, Working, Done }

public static class WorkspaceStatusBucketExtensions
{
    public static string Title(this WorkspaceStatusBucket b) => b switch
    {
        WorkspaceStatusBucket.NeedsInput => "Needs input",
        WorkspaceStatusBucket.Failed => "Failed",
        WorkspaceStatusBucket.ReadyToReview => "Ready to review",
        WorkspaceStatusBucket.Working => "Working",
        _ => "Done",
    };

    public static string Id(this WorkspaceStatusBucket b) => b switch
    {
        WorkspaceStatusBucket.NeedsInput => "needsInput",
        WorkspaceStatusBucket.Failed => "failed",
        WorkspaceStatusBucket.ReadyToReview => "readyToReview",
        WorkspaceStatusBucket.Working => "working",
        _ => "done",
    };
}

/// One row in the Workspaces sidebar (SupervisorSessionBrief in SupervisorChannelsKit).
public sealed record SessionBrief(
    string Id, string Project, string? Subchannel, string Theme, string Title,
    string? Host, string? Cwd, string State, string? LastActivityIso);

public sealed record ThemeGroup(string Id, string? Name, IReadOnlyList<SessionBrief> Sessions);
public sealed record ProjectGroup(string Id, string Project, IReadOnlyList<ThemeGroup> Themes, int SessionCount, string? LatestActivityIso);
public sealed record BucketGroup(WorkspaceStatusBucket Bucket, IReadOnlyList<ProjectGroup> Projects, int SessionCount)
{
    public string Id => Bucket.Id();
    public string Title => Bucket.Title();
}

/// C# port of SupervisorChannelGrouping (shared/SupervisorChannelsKit/.../SupervisorChannelModels.swift)
/// so the Windows sidebar buckets and names sessions exactly like the Mac and iPhone.
public static class WorkspaceGrouping
{
    private static readonly HashSet<string> IgnoredProjectNames =
    [
        "general", "unknown", "null", "undefined", "none", "tmp", "temp",
        "worktrees", "workspaces", "workspace", "home", "users", "dev",
    ];

    private static readonly HashSet<string> NeedsInputStates = ["needs-human", "needs-input", "waiting", "waiting-human", "blocked-on-owner", "permission", "input"];
    private static readonly HashSet<string> FailedStates = ["error", "failed", "infra-blocked", "stalled", "aborted", "crashed", "ci-failed", "blocked"];
    private static readonly HashSet<string> ReadyStates = ["ready", "ready-needs-human", "pr-ready", "pr-not-ready", "ready-to-review", "review", "completed"];
    private static readonly HashSet<string> WorkingStates = ["running", "initializing", "working", "waiting-ci", "in-progress", "active"];

    internal static bool IsUuidOrHexHash(string s)
    {
        var lower = s.ToLowerInvariant();
        if (!lower.All(c => c is (>= '0' and <= '9') or (>= 'a' and <= 'f') or '-')) return false;
        var stripped = lower.Replace("-", "");
        if (stripped.Length == 32 && lower.Contains('-')) return true;
        if (stripped.Length >= 16 && !lower.Contains('-')) return true;
        return false;
    }

    internal static bool IsPromptSlug(string s) =>
        s.Split('-', StringSplitOptions.RemoveEmptyEntries).Length >= 4 && s.Length >= 22;

    public static bool LooksLikeProjectSlug(string raw)
    {
        if (raw.Length == 0 || raw.Length > 36 || raw.Contains(": ") || raw.Contains(' ') ||
            raw.Contains('(') || raw.Contains(')') || raw.StartsWith('[')) return false;
        var lower = raw.ToLowerInvariant();
        if (IgnoredProjectNames.Contains(lower)) return false;
        if (IsUuidOrHexHash(lower)) return false;
        if (IsPromptSlug(lower)) return false;
        return true;
    }

    /// Hides UUID/hash/prompt-slug/generic names: anything that isn't a real project falls to "general".
    public static string NormalizeProject(string? explicitName = null, string? repo = null, string? workspace = null, string? cwd = null)
    {
        var raw = explicitName?.Trim();
        if (raw is { Length: > 0 } && LooksLikeProjectSlug(raw) && !raw.Equals("General", StringComparison.OrdinalIgnoreCase))
            return raw;
        var repoRaw = repo?.Trim();
        if (!string.IsNullOrEmpty(repoRaw))
        {
            var last = repoRaw.Split('/', StringSplitOptions.RemoveEmptyEntries).LastOrDefault();
            if (last is not null && LooksLikeProjectSlug(last)) return last;
        }
        foreach (var candidate in new[] { cwd, workspace })
        {
            var dir = candidate?.Trim();
            if (string.IsNullOrEmpty(dir)) continue;
            // Windows paths come back from Windows hosts; treat '\' like '/'.
            var cleaned = dir.Replace('\\', '/').Trim('/');
            var isPath = cleaned.Contains('/');
            var b = isPath ? cleaned.Split('/').Last() : cleaned;
            if (b.Length > 0 && !b.Equals("workspace", StringComparison.OrdinalIgnoreCase) && (isPath || LooksLikeProjectSlug(b)))
                return b;
        }
        return "general";
    }

    public static bool PrefersProjectDisplayName(string candidate, string existing)
    {
        var c = candidate.Trim();
        var e = existing.Trim();
        if (c.Length == 0) return false;
        if (e.Length == 0) return true;
        var cUpper = c.Any(char.IsUpper);
        var eUpper = e.Any(char.IsUpper);
        return cUpper != eUpper && cUpper;
    }

    public static string SubchannelLeaf(string? raw)
    {
        var t = raw?.Trim().Trim('#', ' ', '/');
        if (string.IsNullOrEmpty(t)) return "";
        var parts = t.Split('/');
        return parts.Length > 1 ? string.Join('/', parts.Skip(1)) : t;
    }

    public static string CanonicalSubchannelKey(string? raw)
    {
        var leaf = SubchannelLeaf(raw);
        if (leaf.Length == 0) return "";
        var replaced = leaf.ToLowerInvariant().Replace("&", " ");
        var sb = new System.Text.StringBuilder();
        var prevDash = false;
        foreach (var ch in replaced)
        {
            if (char.IsLetterOrDigit(ch)) { sb.Append(ch); prevDash = false; }
            else if (!prevDash) { sb.Append('-'); prevDash = true; }
        }
        var slug = sb.ToString().Trim('-');
        return slug switch
        {
            "supervisor" or "ai-agents" or "ai-agents-and-supervisor" => "ai-agents-supervisor",
            "mobile" or "mobile-ios-android" or "mobile-ios-and-android" => "mobile-ios-android",
            "onboarding-and-downloads" => "onboarding-downloads",
            _ => slug,
        };
    }

    private static readonly HashSet<string> NonFailedHealthStates = ["needs-human", "waiting", "waiting-human", "done", "idle-no-pr", "ready-needs-human"];
    private static readonly TimeSpan DefaultMaxFailedAge = TimeSpan.FromHours(48);

    private static bool IsWithinFailedWindow(string? iso, DateTimeOffset? now, TimeSpan maxAge)
    {
        if (now is null) return true;
        if (string.IsNullOrWhiteSpace(iso) || !DateTimeOffset.TryParse(iso, out var parsed)) return false;
        return now.Value - parsed <= maxAge;
    }

    public static WorkspaceStatusBucket StatusBucket(
        SessionBrief session,
        IReadOnlySet<string>? openQuestionThreadKeys = null,
        IReadOnlySet<string>? readyReviewThreadKeys = null,
        IReadOnlySet<string>? failedThreadKeys = null,
        bool authoritativeNeedsYou = false,
        DateTimeOffset? now = null,
        TimeSpan? maxFailedAge = null)
    {
        var lower = session.State.Trim().ToLowerInvariant();
        var window = maxFailedAge ?? DefaultMaxFailedAge;
        if (openQuestionThreadKeys?.Contains(session.Id) == true
            || (!authoritativeNeedsYou && NeedsInputStates.Contains(lower))) return WorkspaceStatusBucket.NeedsInput;
        if (failedThreadKeys?.Contains(session.Id) == true
            || (FailedStates.Contains(lower) && IsWithinFailedWindow(session.LastActivityIso, now, window))) return WorkspaceStatusBucket.Failed;
        if (readyReviewThreadKeys?.Contains(session.Id) == true || ReadyStates.Contains(lower)) return WorkspaceStatusBucket.ReadyToReview;
        if (WorkingStates.Contains(lower)) return WorkspaceStatusBucket.Working;
        return WorkspaceStatusBucket.Done;
    }

    private static bool IsGenericTheme(string s) =>
        s.Equals("General", StringComparison.OrdinalIgnoreCase) || s.Equals("General & Standalone", StringComparison.OrdinalIgnoreCase);

    private static string? CleanThemeName(SessionBrief s, string projectName)
    {
        var rawTheme = s.Theme.Trim();
        var candidate = rawTheme.Length > 0 && !IsGenericTheme(rawTheme) ? rawTheme : SubchannelLeaf(s.Subchannel);
        var trimmed = candidate.Trim();
        if (trimmed.Length == 0 || IsGenericTheme(trimmed) || trimmed.Equals(projectName, StringComparison.OrdinalIgnoreCase)) return null;
        return trimmed;
    }

    private static int Recency(SessionBrief l, SessionBrief r)
    {
        var c = string.CompareOrdinal(r.LastActivityIso ?? "", l.LastActivityIso ?? "");
        return c != 0 ? c : string.Compare(l.Title, r.Title, StringComparison.OrdinalIgnoreCase);
    }

    private static string? MaxIso(IEnumerable<SessionBrief> ss) =>
        ss.Select(s => s.LastActivityIso).OfType<string>().DefaultIfEmpty(null).Max(StringComparer.Ordinal);

    /// All five buckets (always, in order); within each, Project → optional Theme → sessions by recency.
    public static IReadOnlyList<BucketGroup> StatusBucketGroups(
        IEnumerable<SessionBrief> sessions,
        IReadOnlySet<string>? openQuestionThreadKeys = null,
        IReadOnlySet<string>? readyReviewThreadKeys = null,
        IReadOnlySet<string>? failedThreadKeys = null,
        IReadOnlyDictionary<string, string>? displayMap = null,
        IReadOnlySet<string>? pinnedProjects = null,
        bool authoritativeNeedsYou = false,
        DateTimeOffset? now = null,
        TimeSpan? maxFailedAge = null)
    {
        var pinned = (pinnedProjects ?? new HashSet<string>())
            .Select(p => NormalizeProject(p).ToLowerInvariant()).Where(p => p.Length > 0 && p != "general").ToHashSet();
        var byBucket = sessions.GroupBy(s => StatusBucket(s, openQuestionThreadKeys, readyReviewThreadKeys, failedThreadKeys, authoritativeNeedsYou, now, maxFailedAge))
            .ToDictionary(g => g.Key, g => g.ToList());

        return Enum.GetValues<WorkspaceStatusBucket>().Select(bucket =>
        {
            var bucketSessions = byBucket.GetValueOrDefault(bucket) ?? [];
            var byProject = new Dictionary<string, List<SessionBrief>>();
            var labels = new Dictionary<string, string>();
            foreach (var s in bucketSessions)
            {
                var norm = NormalizeProject(s.Project, cwd: s.Cwd);
                var key = norm.ToLowerInvariant();
                var label = key == "general" ? "General" : displayMap?.GetValueOrDefault(key) ?? norm;
                if (!labels.TryGetValue(key, out var existing) || PrefersProjectDisplayName(label, existing)) labels[key] = label;
                (byProject.TryGetValue(key, out var list) ? list : byProject[key] = []).Add(s);
            }

            var projects = byProject.Select(kv =>
            {
                var pKey = kv.Key;
                var projName = labels.GetValueOrDefault(pKey) ?? pKey;
                var sorted = kv.Value.ToList();
                sorted.Sort(Recency);
                var themed = new Dictionary<string, (string Label, List<SessionBrief> Sessions)>();
                var unthemed = new List<SessionBrief>();
                foreach (var s in sorted)
                {
                    if (CleanThemeName(s, projName) is { } theme)
                    {
                        var tKey = CanonicalSubchannelKey(theme);
                        var eff = tKey.Length == 0 ? theme.ToLowerInvariant() : tKey;
                        if (themed.TryGetValue(eff, out var entry)) entry.Sessions.Add(s);
                        else themed[eff] = (theme, [s]);
                    }
                    else unthemed.Add(s);
                }
                var themes = themed
                    .OrderByDescending(t => MaxIso(t.Value.Sessions) ?? "", StringComparer.Ordinal)
                    .ThenBy(t => t.Value.Label, StringComparer.OrdinalIgnoreCase)
                    .Select(t => new ThemeGroup($"{bucket.Id()}:{pKey}:{t.Key}", t.Value.Label, t.Value.Sessions))
                    .ToList();
                if (unthemed.Count > 0) themes.Add(new ThemeGroup($"{bucket.Id()}:{pKey}:_general", null, unthemed));
                return new ProjectGroup($"{bucket.Id()}:{pKey}", projName, themes, sorted.Count, MaxIso(sorted));
            })
            .OrderBy(p => p.Project.Equals("General", StringComparison.OrdinalIgnoreCase))
            .ThenByDescending(p => p.LatestActivityIso ?? "", StringComparer.Ordinal)
            .ThenByDescending(p => pinned.Contains(p.Project.ToLowerInvariant()))
            .ThenBy(p => p.Project, StringComparer.OrdinalIgnoreCase)
            .ToList();
            return new BucketGroup(bucket, projects, bucketSessions.Count);
        }).ToList();
    }

    /// Builds sidebar rows from fleet threads + the project hierarchy, the way
    /// SupervisorWorkspaceWindow.computeSessionBriefs does on the Mac.
    public static List<SessionBrief> SessionBriefs(IEnumerable<FleetThread> threads, IEnumerable<HierarchyProject> hierarchy)
    {
        var hierarchyList = hierarchy.ToList();
        var meta = new Dictionary<string, (string Project, string? Theme)>();
        foreach (var p in hierarchyList)
            foreach (var t in p.Themes)
                foreach (var s in t.Sessions)
                    meta[s.Key] = (p.Name, IsStandalone(t.Name) ? null : t.Name);

        var seen = new HashSet<string>();
        var output = new List<SessionBrief>();
        foreach (var t in threads)
        {
            seen.Add(t.Key);
            var h = meta.TryGetValue(t.Key, out var m) ? m : ((string, string?)?)null;
            var proj = NormalizeProject(t.Project ?? h?.Item1, t.Repo, t.Workspace, t.Cwd);
            var sub = t.Subchannel ?? (h?.Item2 is { } th ? $"{proj}/{th}" : null);
            output.Add(new SessionBrief(t.Key, proj, sub, h?.Item2 ?? "General", t.Title, t.Host, t.Cwd, t.State, t.LastActivityAt));
        }
        foreach (var p in hierarchyList)
        {
            var normProj = NormalizeProject(p.Name, p.Repo);
            foreach (var th in p.Themes)
            {
                var clean = IsStandalone(th.Name) ? null : th.Name;
                var sub = clean is null ? null : $"{normProj}/{clean}";
                foreach (var s in th.Sessions)
                {
                    if (!seen.Add(s.Key)) continue;
                    output.Add(new SessionBrief(s.Key, normProj, sub, clean ?? "General",
                        string.IsNullOrWhiteSpace(s.Title) ? s.Key : s.Title.Trim(), s.Host, s.Cwd, s.State ?? "idle", s.LastActivityAt));
                }
            }
        }
        return output;
    }

    private static bool IsStandalone(string name) => name.Equals("General & Standalone", StringComparison.OrdinalIgnoreCase);

    /// The key sets the Mac feeds into StatusBucket (SupervisorWorkspaceWindow.swift).
    public static (HashSet<string> OpenQuestions, HashSet<string> ReadyReview, HashSet<string> Failed) KeySets(FleetState state, DateTimeOffset? now = null, TimeSpan? maxFailedAge = null)
    {
        var open = new HashSet<string>();
        var ready = new HashSet<string>();
        var failed = new HashSet<string>();
        var window = maxFailedAge ?? DefaultMaxFailedAge;
        foreach (var q in state.Questions)
        {
            if (q.NeedsYou && !string.Equals(q.Kind, "open", StringComparison.OrdinalIgnoreCase)) open.UnionWith(q.AllThreadKeys);
            if (string.Equals(q.Kind, "session-error", StringComparison.OrdinalIgnoreCase)) failed.UnionWith(q.AllThreadKeys);
            if (q.Kind is "completed" or "ready") ready.UnionWith(q.AllThreadKeys);
        }
        foreach (var c in state.NeedsYouCards)
            if (c.ThreadKey is { } k) open.Add(k);
        foreach (var t in state.Threads)
        {
            var stateLower = (t.State ?? "").Trim().ToLowerInvariant();
            if (string.Equals(t.Health, "red", StringComparison.OrdinalIgnoreCase)
                && !NonFailedHealthStates.Contains(stateLower)
                && IsWithinFailedWindow(t.LastActivityAt, now, window))
            {
                failed.Add(t.Key);
            }
            if (t.PrState is { } prs && prs.Equals("OPEN", StringComparison.OrdinalIgnoreCase)) ready.Add(t.Key);
        }
        return (open, ready, failed);
    }
}
