#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
case "$(uname -s)" in
  MINGW*|MSYS*)
    export AMADEUS_BASH=$(cygpath -w /usr/bin/bash.exe)
    export AMADEUS_DIR=$(cygpath -w "$PWD")
    powershell.exe -NoProfile -NonInteractive -Command '
      $ErrorActionPreference = "Stop"
      $task = New-ScheduledTaskAction -Execute $env:AMADEUS_BASH -Argument "update.sh" -WorkingDirectory $env:AMADEUS_DIR
      $timer = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 15)
      $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
      Register-ScheduledTask -TaskName AmadeusNodeUpdate -Action $task -Trigger $timer -Settings $settings -Force | Out-Null'
    ;;
  *)
    if command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
      units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
      mkdir -p "$units"
      [[ $PWD != *[%\"\\]* && $PATH != *[%\"\\]* ]] || exit 1
      cat > "$units/amadeus-node-update.service" <<EOF
[Service]
Type=oneshot
WorkingDirectory=$PWD
Environment="PATH=$PATH"
ExecStart=/bin/bash update.sh
EOF
      cat > "$units/amadeus-node-update.timer" <<EOF
[Timer]
OnActiveSec=5min
OnUnitInactiveSec=15min
[Install]
WantedBy=timers.target
EOF
      systemctl --user daemon-reload
      systemctl --user enable --now amadeus-node-update.timer
    else
      command -v crontab >/dev/null || exit 1
      [[ $PWD != *%* && $PATH != *%* ]] || exit 1
      existing=$(crontab -l 2>&1) || {
        [[ $existing == *"no crontab for"* ]] || exit 1
        existing=
      }
      {
        printf '%s\n' "$existing" | sed '/ # amadeus-node-update$/d'
        printf '*/15 * * * * PATH=%q /bin/bash %q # amadeus-node-update\n' "$PATH" "$PWD/update.sh"
      } | crontab -
    fi
    ;;
esac
