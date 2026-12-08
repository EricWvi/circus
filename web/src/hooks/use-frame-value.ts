import { useEffect, useRef, useState } from "react"

/**
 * `value`, but while `active` it changes at most once per animation frame:
 * a value that changes faster (output streaming in) renders the latest one
 * each frame. Inactive, it is `value` at once.
 */
export function useFrameValue<T>(value: T, active: boolean): T {
  const [shown, setShown] = useState(value)
  const latest = useRef(value)
  const frame = useRef(0)
  useEffect(() => {
    latest.current = value
    if (!active || frame.current !== 0) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      setShown(latest.current)
    })
  }, [value, active])
  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current)
      frame.current = 0
    },
    [],
  )
  return active ? shown : value
}
