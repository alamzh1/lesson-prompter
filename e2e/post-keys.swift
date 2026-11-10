// Настоящие нажатия через систему. Курсор мыши не двигается. Команды: trusted | cmd+shift+k | esc | text:abc
import ApplicationServices
import Foundation

let keyCodes: [String: CGKeyCode] = ["k": 40, "enter": 36, "esc": 53, "backspace": 51, "left": 123, "right": 124, "down": 125, "up": 126, "space": 49]

func post(_ code: CGKeyCode, _ flags: CGEventFlags = [], text: String? = nil) {
    let source = CGEventSource(stateID: .hidSystemState)
    for down in [true, false] {
        guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { continue }
        event.flags = flags
        if let text {
            let units = Array(text.utf16)
            event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
        }
        event.post(tap: .cghidEventTap)
        usleep(15_000)
    }
}

for command in CommandLine.arguments.dropFirst() {
    if command == "trusted" {
        print(AXIsProcessTrusted())
    } else if command.hasPrefix("text:") {
        for letter in command.dropFirst(5) { post(0, [], text: String(letter)) }
    } else {
        var flags: CGEventFlags = []
        var code: CGKeyCode?
        for part in command.split(separator: "+") {
            switch part {
            case "cmd": flags.insert(.maskCommand)
            case "shift": flags.insert(.maskShift)
            case "ctrl": flags.insert(.maskControl)
            default: code = keyCodes[String(part)]
            }
        }
        if let code { post(code, flags) }
    }
    usleep(120_000)
}
