import Foundation
import Testing
@testable import SeRemote

/// The new-terminal sheet lists Se Manager quick terminals above projects and
/// narrows them with the same search text. The filter is pure, so it is
/// exercised here without the host.
struct NewTerminalCatalogQuickTests {
    private func record(
        id: String = "q1",
        title: String? = nil,
        cwd: String = "/work/project",
        target: String = #"{"kind":"workspace"}"#
    ) throws -> QuickTerminalRecordWire {
        let titleJSON = title.map { "\"\($0)\"" } ?? "null"
        let json = """
        {
          "schemaVersion": 1,
          "id": "\(id)",
          "title": \(titleJSON),
          "target": \(target),
          "cwd": "\(cwd)",
          "createdAtUtc": "2026-01-01T00:00:00Z",
          "updatedAtUtc": "2026-01-01T00:00:00Z",
          "terminalIds": [],
          "origin": "created"
        }
        """
        return try JSONDecoder().decode(QuickTerminalRecordWire.self, from: Data(json.utf8))
    }

    @Test func emptyQueryMatchesEveryQuickTerminal() throws {
        let record = try record(title: "Board")
        #expect(NewTerminalCatalog.quickTerminalMatches(record, query: ""))
        #expect(NewTerminalCatalog.quickTerminalMatches(record, query: "   "))
    }

    @Test func queryMatchesTitleOrDirectory() throws {
        let record = try record(title: "Qin Board", cwd: "/Users/me/termul")
        #expect(NewTerminalCatalog.quickTerminalMatches(record, query: "board"))
        #expect(NewTerminalCatalog.quickTerminalMatches(record, query: "TERMUL"))
        #expect(!NewTerminalCatalog.quickTerminalMatches(record, query: "missing"))
    }

    @Test func untitledQuickTerminalMatchesOnDirectoryOnly() throws {
        let record = try record(title: nil, cwd: "/srv/api")
        #expect(NewTerminalCatalog.quickTerminalMatches(record, query: "srv"))
        #expect(!NewTerminalCatalog.quickTerminalMatches(record, query: "untitled"))
    }

    @Test func projectRootTargetDecodesForTheSheet() throws {
        let record = try record(
            target: #"{"kind":"project_root","projectId":"p1","projectRoot":"/work/project"}"#
        )
        switch record.target {
        case let .projectRoot(projectId, projectRoot):
            #expect(projectId == "p1")
            #expect(projectRoot == "/work/project")
        default:
            Issue.record("expected a project_root quick terminal target")
        }
    }
}
