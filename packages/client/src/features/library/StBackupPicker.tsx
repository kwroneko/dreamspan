import { useEffect, useRef, useState } from "react"
import { Button } from "../../ui/Button.tsx"
import { FileDrop } from "../../ui/FileDrop.tsx"

export function StBackupPicker({
  disabled,
  onPick,
  onReady
}: {
  disabled: boolean
  onPick: () => void
  onReady: (root: string) => Promise<void>
}) {
  const request = useRef<XMLHttpRequest | null>(null)
  const [progress, setProgress] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  const read = (file: File) => {
    onPick()
    setError(null)
    if (!file.size || file.size > 8 * 1024 ** 3) {
      setError("Choose a non-empty SillyTavern ZIP of up to 8 GiB.")
      return
    }
    const xhr = new XMLHttpRequest()
    request.current = xhr
    xhr.open("POST", "/_android/st-zip")
    xhr.setRequestHeader("Content-Type", "application/zip")
    xhr.upload.onprogress = (event) => {
      setProgress(
        event.loaded >= file.size
          ? "Unpacking backup…"
          : `Reading backup… ${Math.floor((event.loaded * 100) / file.size)}%`
      )
    }
    xhr.onload = () => {
      if (xhr.status === 200) {
        const { root } = JSON.parse(xhr.responseText) as { root: string }
        void onReady(root)
      } else setError(xhr.responseText || "Could not open this backup.")
    }
    xhr.onerror = () => setError("Could not read the backup. Save the ZIP to Downloads and try again.")
    xhr.onloadend = () => {
      request.current = null
      setProgress(null)
    }
    setProgress("Reading backup…")
    xhr.send(file)
  }
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p>
        In SillyTavern, open <strong>User Settings → Account → Download Backup</strong>. Save the ZIP to Downloads and
        choose it here. Leave it zipped.
      </p>
      <p className="text-muted">
        Dreamspan reads the backup on this phone. Keep the ZIP private. Set up your provider separately in Settings →
        Connections.
      </p>
      {progress === null ? (
        <FileDrop
          label="Choose backup ZIP"
          accept=".zip,application/zip"
          disabled={disabled}
          description="Review the contents before importing."
          onFiles={([file]) => {
            if (file) read(file)
          }}
        />
      ) : (
        <div className="flex items-center justify-between gap-2">
          <span role="status">{progress}</span>
          <Button hint="Stop opening this backup." onClick={() => request.current?.abort()}>
            Cancel
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
    </div>
  )
}
