// Печатает окна процесса глазами WindowServer: уровень и sharingType (0 — закрыто от захвата).
import CoreGraphics
import Foundation

let pid = Int(CommandLine.arguments[1]) ?? -1
let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
let mine = list.filter { ($0[kCGWindowOwnerPID as String] as? Int) == pid }
let rows: [[String: Any]] = mine.map { w in
    let bounds = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
    return [
        "layer": w[kCGWindowLayer as String] as? Int ?? 0,
        "sharing": w[kCGWindowSharingState as String] as? Int ?? -1,
        "width": bounds["Width"] as? Double ?? 0,
        "height": bounds["Height"] as? Double ?? 0,
        "onScreen": w[kCGWindowIsOnscreen as String] as? Bool ?? false,
    ]
}
let data = try JSONSerialization.data(withJSONObject: rows)
print(String(data: data, encoding: .utf8)!)
