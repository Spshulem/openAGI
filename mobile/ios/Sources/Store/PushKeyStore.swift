import Foundation
import Security

// Its own error rather than CredentialsError: the notification service
// extension compiles this file without Credentials.swift.
public enum PushKeyError: Error, Equatable {
    case keychain(OSStatus)
}

// The 32-byte AES key that seals every supervisor push for this phone. The
// phone makes it, hands it to its own daemon over the tailnet, and never
// gives it to the relay. The widget (Live Activity) and the notification
// service extension read it to decrypt, so it lives in the same shared
// keychain group as Credentials and is readable after first unlock: a locked
// phone still has to draw the Live Activity and rewrite an alert.
//
// Same deliberate choice as Credentials: no kSecAttrAccessGroup. The app,
// widget and notification extension each declare exactly one (identical)
// keychain-access-groups entry, so each lands in that shared group by
// default. See the long comment in Credentials.swift for why naming the
// group explicitly breaks every build this project produces.
public enum PushKeyStore {
    static let service = "sh.openagi.mobile.pushkey"
    static let account = "primary"
    private static let mirrorFilename = "push-key.bin"

    private static var mirrorURL: URL {
        SharedContainer.url.appendingPathComponent(mirrorFilename)
    }

    /// True when the App Group mirror exists and contains a valid 32-byte key.
    public static func hasSharedMirror() -> Bool {
        guard let data = try? Data(contentsOf: mirrorURL), data.count == 32 else { return false }
        return true
    }

    private static func loadMirror() -> Data? {
        guard let data = try? Data(contentsOf: mirrorURL), data.count == 32 else { return nil }
        return data
    }

    private static func saveMirror(_ key: Data) {
        guard key.count == 32 else { return }
        let url = mirrorURL
        let dir = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        do {
            try key.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        } catch {
            // Best-effort mirror; Keychain remains primary.
        }
    }

    private static func clearMirror() {
        try? FileManager.default.removeItem(at: mirrorURL)
    }

    public static func load() -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true
        ]
        var item: CFTypeRef?
        if SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
           let data = item as? Data, data.count == 32 {
            return data
        }
        // Fallback to the App Group mirror so Widget & NotificationService extensions
        // can still decrypt pushes when Keychain access groups differ across signing profiles.
        return loadMirror()
    }

    // The existing key, or a fresh one saved first. Reusing it across token
    // rotations is fine: the daemon replaces this node's record either way.
    public static func loadOrCreate() throws -> Data {
        if let existing = load() {
            // Heal any existing install whose key was only in an app-private keychain group.
            if loadMirror() != existing {
                saveMirror(existing)
            }
            return existing
        }
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        guard status == errSecSuccess else { throw PushKeyError.keychain(status) }
        let key = Data(bytes)
        try save(key)
        return key
    }

    static func save(_ key: Data) throws {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)
        query[kSecValueData as String] = key
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        let status = SecItemAdd(query as CFDictionary, nil)
        guard status == errSecSuccess else { throw PushKeyError.keychain(status) }
        saveMirror(key)
    }

    public static func clear() {
        SecItemDelete([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ] as CFDictionary)
        clearMirror()
    }
}
