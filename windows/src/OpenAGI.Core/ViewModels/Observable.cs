using System.ComponentModel;
using System.Runtime.CompilerServices;
using System.Windows.Input;

namespace OpenAGI.Core.ViewModels;

public abstract class ObservableObject : INotifyPropertyChanged
{
    public event PropertyChangedEventHandler? PropertyChanged;

    protected bool Set<T>(ref T field, T value, [CallerMemberName] string? name = null)
    {
        if (EqualityComparer<T>.Default.Equals(field, value)) return false;
        field = value;
        OnPropertyChanged(name);
        return true;
    }

    protected void OnPropertyChanged([CallerMemberName] string? name = null) =>
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));
}

/// Minimal async ICommand: disabled while running, re-evaluates CanExecute on demand.
public sealed class AsyncCommand(Func<object?, Task> execute, Func<object?, bool>? canExecute = null) : ICommand
{
    private bool _running;
    public event EventHandler? CanExecuteChanged;

    public AsyncCommand(Func<Task> execute, Func<bool>? canExecute = null)
        : this(_ => execute(), canExecute is null ? null : _ => canExecute()) { }

    public bool IsRunning => _running;
    public bool CanExecute(object? parameter) => !_running && (canExecute?.Invoke(parameter) ?? true);

    public async void Execute(object? parameter) => await ExecuteAsync(parameter);

    public async Task ExecuteAsync(object? parameter = null)
    {
        if (!CanExecute(parameter)) return;
        _running = true;
        RaiseCanExecuteChanged();
        try { await execute(parameter); }
        finally
        {
            _running = false;
            RaiseCanExecuteChanged();
        }
    }

    public void RaiseCanExecuteChanged() => CanExecuteChanged?.Invoke(this, EventArgs.Empty);
}

internal static class UiThread
{
    /// Dispatches view-model mutations onto the UI dispatcher or captured
    /// SynchronizationContext while keeping network I/O on background threads.
    /// Falls back inline when no dispatcher or context is present (headless tests).
    public static Task RunAsync(SynchronizationContext? context, Func<Action, bool>? dispatch, Action action)
    {
        if (dispatch is not null)
        {
            var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var queued = dispatch(() =>
            {
                try { action(); tcs.TrySetResult(); }
                catch (Exception e) { tcs.TrySetException(e); }
            });
            if (!queued) tcs.TrySetResult();
            return tcs.Task;
        }
        if (context is not null && !ReferenceEquals(SynchronizationContext.Current, context))
        {
            var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            context.Post(_ =>
            {
                try { action(); tcs.TrySetResult(); }
                catch (Exception e) { tcs.TrySetException(e); }
            }, null);
            return tcs.Task;
        }
        action();
        return Task.CompletedTask;
    }
}

internal static class CollectionSync
{
    /// Replaces a list's contents in place only when they differ, so bound
    /// lists don't flicker or lose scroll position on every poll.
    public static void SyncTo<T>(this System.Collections.ObjectModel.ObservableCollection<T> target, IReadOnlyList<T> source)
    {
        if (target.Count == source.Count && target.SequenceEqual(source)) return;
        // Append-only fast path (new chat lines).
        if (source.Count > target.Count && target.SequenceEqual(source.Take(target.Count)))
        {
            foreach (var item in source.Skip(target.Count)) target.Add(item);
            return;
        }
        target.Clear();
        foreach (var item in source) target.Add(item);
    }

    /// Key-based diff sync: preserves unchanged row identities and updates
    /// changed rows in place instead of clearing the entire collection.
    public static void SyncTo<T, TKey>(
        this System.Collections.ObjectModel.ObservableCollection<T> target,
        IReadOnlyList<T> source,
        Func<T, TKey> keySelector,
        Func<T, T, bool> contentEquals) where TKey : notnull
    {
        var sameOrder = target.Count == source.Count
            && target.Zip(source).All(p => EqualityComparer<TKey>.Default.Equals(keySelector(p.First), keySelector(p.Second)));
        if (sameOrder)
        {
            for (var i = 0; i < source.Count; i++)
            {
                if (!contentEquals(target[i], source[i])) target[i] = source[i];
            }
            return;
        }
        var targetKeys = new HashSet<TKey>(target.Select(keySelector));
        var sourceKeys = new HashSet<TKey>(source.Select(keySelector));
        for (var i = target.Count - 1; i >= 0; i--)
        {
            if (!sourceKeys.Contains(keySelector(target[i]))) target.RemoveAt(i);
        }
        for (var i = 0; i < source.Count; i++)
        {
            var desiredKey = keySelector(source[i]);
            if (i < target.Count && EqualityComparer<TKey>.Default.Equals(keySelector(target[i]), desiredKey))
            {
                if (!contentEquals(target[i], source[i])) target[i] = source[i];
            }
            else if (targetKeys.Contains(desiredKey))
            {
                var existingIdx = -1;
                for (var j = i + 1; j < target.Count; j++)
                {
                    if (EqualityComparer<TKey>.Default.Equals(keySelector(target[j]), desiredKey)) { existingIdx = j; break; }
                }
                if (existingIdx >= 0)
                {
                    target.Move(existingIdx, i);
                    if (!contentEquals(target[i], source[i])) target[i] = source[i];
                }
                else
                {
                    target.Insert(i, source[i]);
                }
            }
            else
            {
                target.Insert(i, source[i]);
            }
        }
    }
}
