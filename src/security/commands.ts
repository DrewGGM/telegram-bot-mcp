/**
 * Hard deny-list for shell commands. This is the non-negotiable safety net that
 * applies to EVERY session, including `full` (bypassPermissions) mode: it runs
 * inside a Claude Code PreToolUse hook, outside the reach of the LLM.
 *
 * It is a net, not a sandbox: it blocks catastrophic command *classes*, while
 * path confinement is handled separately by the allowlist (paths.ts).
 */

export interface CommandCheck {
  allowed: boolean;
  /** Human-readable name of the rule that fired, when denied. */
  rule?: string;
}

interface DenyRule {
  name: string;
  pattern: RegExp;
}

const DENY_RULES: DenyRule[] = [
  {
    name: "disk destruction",
    pattern: /\b(format(\.com)?\s+[a-z]:|diskpart|mkfs(\.\w+)?|fdisk|dd\s+if=|format-volume|clear-disk)/i,
  },
  {
    name: "system power",
    pattern: /\b(shutdown(\.exe)?\b|restart-computer|stop-computer|reboot\b|logoff\b)/i,
  },
  {
    name: "registry write",
    pattern:
      /\b(reg(\.exe)?\s+(add|delete|import)|regedit(\s|$)|(set|new|remove|rename|copy|move|clear)-item(property)?\s+[^|;&]*(\bhk(lm|cu|cr|u|cc):|registry::))/i,
  },
  {
    name: "persistence (services/tasks)",
    pattern: /\b(schtasks\s+\/create|sc(\.exe)?\s+(create|config)|register-scheduledtask|new-service)\b/i,
  },
  {
    name: "boot/recovery tampering",
    pattern: /\b(bcdedit|vssadmin\s+delete|wbadmin\s+delete|cipher\s+\/w)/i,
  },
  {
    name: "system dir modification",
    pattern:
      /\b(rm|del|erase|rmdir|rd|remove-item|move|mv|ren|rename|copy-item|takeown|icacls|attrib)\b[^|&;]*\\(windows|system32|program files( \(x86\))?)\\/i,
  },
  {
    name: "recursive delete at drive root",
    pattern: /\b(rm|del|erase|rmdir|rd|remove-item)\b[^|&;]*(\s|["'])([a-z]:[\\/]|[\\/])(\s|["']|\*|$|-)/i,
  },
  {
    name: "recursive delete of the home folder",
    pattern:
      /\b(rm|del|erase|rmdir|rd|remove-item)\b[^|&;]*(\s|["'])(~|\$home|\$\{home\}|%userprofile%|\$env:userprofile)[\\/]?(\*)?(\s|["']|$)/i,
  },
  {
    name: "download-and-execute",
    pattern:
      /\b(iex\b|invoke-expression|(curl|wget|iwr|invoke-webrequest)[^|]*\|\s*(sh|bash|pwsh|powershell|iex|node|python))/i,
  },
  {
    // Any prefix PowerShell accepts for -EncodedCommand (-e, -ec, -en … -encodedcommand), with - or /.
    name: "encoded command",
    pattern:
      /\b(pwsh|powershell)(\.exe)?\b[^|;&]*\s[-/](e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)(?=\s|$)/i,
  },
  {
    name: "credential access",
    pattern:
      /\b(cmdkey|vaultcmd|mimikatz|lsass|procdump[^|]*lsass)\b|\\(credentials|login data|cookies)\b|dpapi(::|\s)/i,
  },
  {
    name: "firewall/defender tampering",
    pattern:
      /\b(netsh\s+(advfirewall|firewall)\s+(set|add|delete)|set-mppreference|add-mppreference|defender[^|]*-disable)/i,
  },
  {
    name: "user/group manipulation",
    pattern: /\b(net\s+(user|localgroup)\b[^|&;]*(\/add|\/delete)|new-localuser|add-localgroupmember)\b/i,
  },
  {
    // The daemon is a plain node.exe, so killing node by name kills the bridge too.
    name: "shutdown of this bridge",
    pattern:
      /\b(taskkill\b[^|&;]*[-/]im\s+["']?node(\.exe)?\b|(stop-process|spps|kill)\b[^|&;]*-n(ame)?\s+["']?node\b|(get-process|gps|ps)\s+(-n(ame)?\s+)?["']?node\b[^;&]*\|\s*(stop-process|spps|kill)\b|(pkill|killall)\b[^|&;]*\bnode\b|(stop-process|taskkill)\b[^|&;]*telegram-bot-mcp)/i,
  },
];

export function checkCommand(command: string): CommandCheck {
  for (const rule of DENY_RULES) {
    if (rule.pattern.test(command)) {
      return { allowed: false, rule: rule.name };
    }
  }
  return { allowed: true };
}
