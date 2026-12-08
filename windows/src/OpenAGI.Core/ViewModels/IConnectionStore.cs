using OpenAGI.Core.Hub;

namespace OpenAGI.Core.ViewModels;

/// Persists the paired Hub credential. The Windows app protects it with DPAPI
/// (per-user); tests use an in-memory store.
public interface IConnectionStore
{
    HubConnection? Load();
    void Save(HubConnection connection);
    void Clear();
}

public sealed class InMemoryConnectionStore : IConnectionStore
{
    private HubConnection? _c;
    public HubConnection? Load() => _c;
    public void Save(HubConnection connection) => _c = connection;
    public void Clear() => _c = null;
}
