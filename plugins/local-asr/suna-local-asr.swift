import AVFAudio
import Foundation
import Speech

private enum Language: String, Codable {
    case zh, en, ja

    var locale: Locale {
        switch self {
        case .zh: Locale(identifier: "zh-CN")
        case .en: Locale(identifier: "en-US")
        case .ja: Locale(identifier: "ja-JP")
        }
    }
}

private struct Response: Encodable {
    let status: String
    var text: String? = nil
    var language: Language? = nil
    var code: String? = nil
}

private enum TranscriptionError: Error {
    case languageAssetUnavailable
}

@available(macOS 26.0, *)
private func transcribe<Module: SpeechModule>(
    _ file: AVAudioFile,
    using module: Module,
    text: @Sendable @escaping (Module.Result) -> AttributedString
) async throws -> String {
    if await AssetInventory.status(forModules: [module]) != .installed {
        do {
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
                try await request.downloadAndInstall()
            }
        } catch {
            throw TranscriptionError.languageAssetUnavailable
        }
        guard await AssetInventory.status(forModules: [module]) == .installed else {
            throw TranscriptionError.languageAssetUnavailable
        }
    }

    let analyzer = SpeechAnalyzer(
        modules: [module],
        options: .init(priority: .userInitiated, modelRetention: .lingering)
    )
    let results = Task {
        var transcription = ""
        for try await result in module.results where result.isFinal {
            transcription += String(text(result).characters)
        }
        return transcription.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    do {
        guard let lastSample = try await analyzer.analyzeSequence(from: file) else {
            results.cancel()
            await analyzer.cancelAndFinishNow()
            return ""
        }
        try await analyzer.finalizeAndFinish(through: lastSample)
        return try await results.value
    } catch {
        results.cancel()
        await analyzer.cancelAndFinishNow()
        throw error
    }
}

@available(macOS 26.0, *)
private func run(_ url: URL, language: Language) async -> Response {
    guard let file = try? AVAudioFile(forReading: url) else {
        return Response(status: "failed", code: "ASR_AUDIO_UNREADABLE")
    }
    guard file.length > 0 else {
        return Response(status: "empty", language: language)
    }

    do {
        let text: String
        if SpeechTranscriber.isAvailable,
           let locale = await SpeechTranscriber.supportedLocale(equivalentTo: language.locale) {
            let module = SpeechTranscriber(locale: locale, preset: .transcription)
            text = try await transcribe(file, using: module, text: \.text)
        } else if let locale = await DictationTranscriber.supportedLocale(equivalentTo: language.locale) {
            let module = DictationTranscriber(locale: locale, preset: .longDictation)
            text = try await transcribe(file, using: module, text: \.text)
        } else {
            return Response(status: "unavailable", code: "ASR_LANGUAGE_UNAVAILABLE")
        }
        return text.isEmpty
            ? Response(status: "empty", language: language)
            : Response(status: "completed", text: text, language: language)
    } catch TranscriptionError.languageAssetUnavailable {
        return Response(status: "unavailable", code: "ASR_LANGUAGE_ASSET_UNAVAILABLE")
    } catch {
        return Response(status: "failed", code: "ASR_TRANSCRIPTION_FAILED")
    }
}

@main private struct LocalASR {
    static func main() async throws {
        let arguments = Array(CommandLine.arguments.dropFirst())
        let response: Response
        if arguments.count != 2 || Language(rawValue: arguments[0]) == nil {
            response = Response(status: "failed", code: "ASR_INVALID_ARGUMENTS")
        } else if #available(macOS 26.0, *), let language = Language(rawValue: arguments[0]) {
            response = await run(URL(fileURLWithPath: arguments[1]), language: language)
        } else {
            response = Response(status: "unavailable", code: "ASR_PLATFORM_UNAVAILABLE")
        }
        FileHandle.standardOutput.write(try JSONEncoder().encode(response))
    }
}
