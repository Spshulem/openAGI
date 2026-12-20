import Foundation
import Security
import SwiftUI

/// Keychain-backed named secret vault for iOS.
/// Only `{ id, label, envName }` metadata is stored in UserDefaults; raw secret values
/// live exclusively in the iOS Keychain under service `ai.openagi.secret-vault`.
/// Intentionally omits `kSecAttrAccessGroup` so ad-hoc Simulator builds work cleanly.
enum OpenAGISecretVault {
    static let service = "ai.openagi.secret-vault"
    private static let indexDefaultsKey = "openagi.secretVault.index.v1"

    struct Entry: Codable, Hashable, Identifiable, Sendable {
        let id: String
        let label: String
        let envName: String
    }

    static func listEntries() -> [Entry] {
        guard let data = UserDefaults.standard.data(forKey: indexDefaultsKey),
              let entries = try? JSONDecoder().decode([Entry].self, from: data) else {
            return []
        }
        return entries.sorted { $0.label.localizedCaseInsensitiveCompare($1.label) == .orderedAscending }
    }

    private static func saveIndex(_ entries: [Entry]) {
        if let data = try? JSONEncoder().encode(entries) {
            UserDefaults.standard.set(data, forKey: indexDefaultsKey)
        }
    }

    static func saveSecret(label: String, envName: String, value: String) -> Result<Entry, Error> {
        let cleanLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanEnv = envName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanLabel.isEmpty, !cleanEnv.isEmpty, !value.isEmpty else {
            return .failure(NSError(
                domain: service,
                code: 400,
                userInfo: [NSLocalizedDescriptionKey: "Label, env variable name, and value are required."]
            ))
        }

        var entries = listEntries()
        let id: String
        if let existingIdx = entries.firstIndex(where: { $0.label.caseInsensitiveCompare(cleanLabel) == .orderedSame }) {
            id = entries[existingIdx].id
            entries[existingIdx] = Entry(id: id, label: cleanLabel, envName: cleanEnv)
        } else {
            id = UUID().uuidString
            entries.append(Entry(id: id, label: cleanLabel, envName: cleanEnv))
        }

        guard let valueData = value.data(using: .utf8) else {
            return .failure(NSError(
                domain: service,
                code: 400,
                userInfo: [NSLocalizedDescriptionKey: "Could not encode secret value."]
            ))
        }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: id
        ]
        SecItemDelete(query as CFDictionary)

        var attrs = query
        attrs[kSecValueData as String] = valueData
        attrs[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let status = SecItemAdd(attrs as CFDictionary, nil)
        guard status == errSecSuccess else {
            return .failure(NSError(
                domain: service,
                code: Int(status),
                userInfo: [NSLocalizedDescriptionKey: "Keychain save failed (status \(status))."]
            ))
        }

        saveIndex(entries)
        return .success(Entry(id: id, label: cleanLabel, envName: cleanEnv))
    }

    static func readSecret(id: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: id,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func deleteEntry(id: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: id
        ]
        SecItemDelete(query as CFDictionary)
        saveIndex(listEntries().filter { $0.id != id })
    }
}

struct SecretHandoffRequest: Identifiable {
    let id = UUID()
    let threadKey: String?
    let envName: String?
}

/// Masked modal sheet for delivering a secret out-of-band to a Paseo coding session
/// via `POST /fleet/api/secrets/deliver` without ever placing the secret in chat text.
struct SecretHandoffSheet: View {
    let client: DaemonClient
    let threads: [FleetThread]
    let initialThreadKey: String?
    let initialEnvName: String?

    @Environment(\.dismiss) private var dismiss

    enum EntryMode: String, CaseIterable, Identifiable {
        case masked = "One-Time Masked"
        case vault = "Saved Vault"
        var id: String { rawValue }
    }

    @State private var mode: EntryMode = .masked
    @State private var selectedThreadKey: String = ""
    @State private var threadFilter: String = ""
    @State private var envName: String = ""
    @State private var secretValue: String = ""
    @State private var saveToVault: Bool = false
    @State private var vaultLabel: String = ""
    @State private var vaultEntries: [OpenAGISecretVault.Entry] = []
    @State private var selectedVaultId: String = ""
    @State private var instruction: String = ""
    @State private var cleanupAfterUse: Bool = true
    @State private var isDelivering: Bool = false
    @State private var statusMessage: String?
    @State private var statusIsError: Bool = false

    private var paseoThreads: [FleetThread] {
        let q = threadFilter.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return threads
            .filter { $0.key.hasPrefix("paseo:") && ($0.state?.lowercased() != "archived") }
            .filter { t in
                guard !q.isEmpty else { return true }
                let label = (t.title ?? "").lowercased()
                return label.contains(q)
                    || t.key.lowercased().contains(q)
                    || (t.workspace?.lowercased().contains(q) ?? false)
            }
            .prefix(40)
            .map { $0 }
    }

    private var canDeliver: Bool {
        guard !isDelivering, !selectedThreadKey.isEmpty else { return false }
        if mode == .vault {
            return !selectedVaultId.isEmpty
        }
        return !envName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !secretValue.isEmpty
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("Delivered directly as an ephemeral 0600 `.env` file on the target Paseo host. The raw value never enters chat history or model context.")
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                }

                Section("Target Paseo Session") {
                    TextField("Filter sessions…", text: $threadFilter)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Picker("Session", selection: $selectedThreadKey) {
                        Text("Choose a session…").tag("")
                        if !selectedThreadKey.isEmpty,
                           !paseoThreads.contains(where: { $0.key == selectedThreadKey }) {
                            Text(selectedThreadKey).tag(selectedThreadKey)
                        }
                        ForEach(paseoThreads, id: \.key) { thread in
                            Text("\(thread.title ?? thread.key) — \(thread.workspace ?? "Paseo")")
                                .tag(thread.key)
                        }
                    }
                }

                Section("Secret Source") {
                    Picker("Source", selection: $mode) {
                        ForEach(EntryMode.allCases) { m in
                            Text(m.rawValue).tag(m)
                        }
                    }
                    .pickerStyle(.segmented)

                    if mode == .vault {
                        if vaultEntries.isEmpty {
                            Text("No saved keys in your Keychain vault yet. Switch to One-Time Masked and turn on “Save to Keychain Vault”.")
                                .font(.footnote)
                                .foregroundStyle(Theme.muted)
                        } else {
                            Picker("Saved Key", selection: $selectedVaultId) {
                                Text("Select a saved key…").tag("")
                                ForEach(vaultEntries) { entry in
                                    Text("\(entry.label) ($\(entry.envName))").tag(entry.id)
                                }
                            }
                            if !selectedVaultId.isEmpty {
                                Button("Remove from Keychain", role: .destructive) {
                                    OpenAGISecretVault.deleteEntry(id: selectedVaultId)
                                    vaultEntries = OpenAGISecretVault.listEntries()
                                    selectedVaultId = vaultEntries.first?.id ?? ""
                                }
                            }
                        }
                    } else {
                        TextField("Env Variable Name (e.g. ELEVENLABS_API_KEY)", text: $envName)
                            .textInputAutocapitalization(.characters)
                            .autocorrectionDisabled()
                        SecureField("Secret value (masked, never logged)", text: $secretValue)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        Toggle("Save to Keychain Vault", isOn: $saveToVault)
                        if saveToVault {
                            TextField("Vault Label (e.g. ElevenLabs — Pro)", text: $vaultLabel)
                        }
                    }
                }

                Section("Delivery Options") {
                    TextField("Optional instruction (no secret values)", text: $instruction, axis: .vertical)
                        .lineLimit(1...3)
                    Toggle("Delete temporary .env after use", isOn: $cleanupAfterUse)
                }

                if let statusMessage {
                    Section {
                        Text(statusMessage)
                            .font(.footnote)
                            .foregroundStyle(statusIsError ? Theme.alert : Theme.live)
                    }
                }

                Section {
                    Button {
                        Task { await deliver() }
                    } label: {
                        HStack {
                            Spacer()
                            if isDelivering {
                                ProgressView()
                            } else {
                                Label("Deliver Out-of-Band", systemImage: "paperplane.fill")
                                    .fontWeight(.semibold)
                            }
                            Spacer()
                        }
                    }
                    .disabled(!canDeliver)
                    .accessibilityIdentifier("secret-handoff-deliver-btn")
                }
            }
            .navigationTitle("Send Secret")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
            .onAppear {
                vaultEntries = OpenAGISecretVault.listEntries()
                selectedVaultId = vaultEntries.first?.id ?? ""
                if let initialThreadKey, !initialThreadKey.isEmpty {
                    selectedThreadKey = initialThreadKey
                }
                if let initialEnvName, !initialEnvName.isEmpty {
                    envName = initialEnvName
                    if let match = vaultEntries.first(where: { $0.envName.caseInsensitiveCompare(initialEnvName) == .orderedSame }) {
                        selectedVaultId = match.id
                        mode = .vault
                    }
                }
            }
        }
    }

    private func deliver() async {
        isDelivering = true
        statusMessage = nil
        statusIsError = false
        defer { isDelivering = false }

        let resolvedEnv: String
        let resolvedVal: String
        if mode == .vault {
            guard let entry = vaultEntries.first(where: { $0.id == selectedVaultId }),
                  let stored = OpenAGISecretVault.readSecret(id: entry.id) else {
                statusIsError = true
                statusMessage = "Could not read selected key from iOS Keychain."
                return
            }
            resolvedEnv = entry.envName
            resolvedVal = stored
        } else {
            resolvedEnv = envName.trimmingCharacters(in: .whitespacesAndNewlines)
            resolvedVal = secretValue
            if saveToVault {
                let label = vaultLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? resolvedEnv : vaultLabel
                switch OpenAGISecretVault.saveSecret(label: label, envName: resolvedEnv, value: resolvedVal) {
                case .success:
                    vaultEntries = OpenAGISecretVault.listEntries()
                case let .failure(err):
                    statusIsError = true
                    statusMessage = err.localizedDescription
                    return
                }
            }
        }

        let trimmedInstr = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        let result = await client.deliverSecretOutOfBand(
            key: selectedThreadKey,
            envName: resolvedEnv,
            value: resolvedVal,
            instruction: trimmedInstr.isEmpty ? nil : trimmedInstr,
            queue: true,
            cleanupAfterUse: cleanupAfterUse
        )
        if result.ok {
            secretValue = ""
            statusIsError = false
            statusMessage = "Delivered $\(resolvedEnv) out-of-band (\(result.mode ?? "env file"))."
        } else {
            statusIsError = true
            statusMessage = result.detail
        }
    }
}
