import type { Api, PowerSchoolEvent } from '@shared/types'

declare global {
  interface Window {
    api: Api
    onPowerSchoolEvent: (listener: (event: PowerSchoolEvent) => void) => () => void
  }
}
