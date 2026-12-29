import BackgroundTasks
import UIKit

@MainActor
final class TranslationBackgroundExecution {
    private struct Run {
        var shortTask: UIBackgroundTaskIdentifier = .invalid
        var identifier: String?
        var continued: BGTask?
        var completed = 0
        var total = 0
        let onExpiration: @MainActor () -> Void
    }

    private var runs: [String: Run] = [:]

    func begin(_ id: String, local: Bool, userInitiated: Bool, onExpiration: @escaping @MainActor () -> Void) {
        guard runs[id] == nil else { return }
        let app = UIApplication.shared
        app.isIdleTimerDisabled = true
        runs[id] = Run(onExpiration: onExpiration)
        runs[id]?.shortTask = app.beginBackgroundTask(withName: "文章翻译") { [weak self] in
            self?.endShortTask(id)
        }
        guard local, userInitiated, app.applicationState == .active, #available(iOS 26, *) else { return }

        // Each run gets a fresh UUID. Registration lives for the lifetime of the process.
        let identifier = "io.suhui.ios.translation.\(id)"
        let scheduler = BGTaskScheduler.shared
        guard scheduler.register(forTaskWithIdentifier: identifier, using: .main, launchHandler: { [weak self] task in
            MainActor.assumeIsolated {
                guard let self, self.runs[id]?.identifier == identifier,
                      let continued = task as? BGContinuedProcessingTask else {
                    task.setTaskCompleted(success: false)
                    return
                }
                self.runs[id]?.continued = continued
                self.endShortTask(id)
                continued.expirationHandler = { [weak self] in
                    Task { @MainActor in
                        self?.runs[id]?.onExpiration()
                        self?.end(id, success: false)
                    }
                }
                self.publishProgress(id)
            }
        }) else { return }
        runs[id]?.identifier = identifier
        if #available(iOS 27, *) {
            Task.detached { [weak self] in
                do {
                    try await BGTaskScheduler.shared.submitTaskRequest(Self.request(identifier))
                    // end may have cancelled before submission reached the scheduler.
                    await self?.submissionFinished(id, identifier: identifier)
                } catch {
                    // Rejected requests leave the UIKit task in effect.
                    await self?.submissionFailed(id)
                }
            }
        } else {
            do {
                try scheduler.submit(Self.request(identifier))
            } catch {
                submissionFailed(id)
            }
        }
    }

    @available(iOS 26, *)
    private nonisolated static func request(_ identifier: String) -> BGContinuedProcessingTaskRequest {
        let request = BGContinuedProcessingTaskRequest(identifier: identifier, title: "文章翻译", subtitle: "正在翻译")
        request.strategy = .fail
        return request
    }

    private func submissionFinished(_ id: String, identifier: String) {
        if runs[id] == nil {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
        }
    }

    private func submissionFailed(_ id: String) {
        runs[id]?.identifier = nil
    }

    func updateProgress(_ id: String, completed: Int, total: Int) {
        runs[id]?.completed = completed
        runs[id]?.total = total
        if #available(iOS 26, *) { publishProgress(id) }
    }

    @available(iOS 26, *)
    private func publishProgress(_ id: String) {
        guard let run = runs[id], run.total > 0, let task = run.continued as? BGContinuedProcessingTask else { return }
        task.progress.totalUnitCount = Int64(run.total)
        task.progress.completedUnitCount = Int64(run.completed)
    }

    private func endShortTask(_ id: String) {
        guard let task = runs[id]?.shortTask, task != .invalid else { return }
        runs[id]?.shortTask = .invalid
        UIApplication.shared.endBackgroundTask(task)
    }

    func end(_ id: String, success: Bool) {
        endShortTask(id)
        guard let run = runs.removeValue(forKey: id) else { return }
        if let task = run.continued {
            task.expirationHandler = nil
            task.setTaskCompleted(success: success)
        } else if let identifier = run.identifier {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
        }
        if runs.isEmpty { UIApplication.shared.isIdleTimerDisabled = false }
    }
}
