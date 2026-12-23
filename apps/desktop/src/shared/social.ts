/// The social networks a finished export can be posted to, and the wire shapes
/// between the renderer's forms, `main/social.ts` and `native/src/social.rs`.

export const SOCIAL_NETWORKS = ['youtube', 'tiktok', 'facebook', 'x'] as const
export type SocialNetwork = typeof SOCIAL_NETWORKS[number]

export const SOCIAL_CHANGED = 'social:changed'
export const SOCIAL_PROGRESS = 'social:progress'

/// Fixed, not picked at random: X matches a registered redirect address
/// exactly, port included.
export const SOCIAL_REDIRECT_PORT = 47823

/// The redirect address the user registers in their developer app. Facebook
/// accepts plain http for the name `localhost` only.
export const socialRedirectUri = (network: SocialNetwork, port = SOCIAL_REDIRECT_PORT): string =>
  `http://${network === 'facebook' ? 'localhost' : '127.0.0.1'}:${port}/callback`

/// Where each network registers a developer app.
export const SOCIAL_CONSOLES: Record<SocialNetwork, string> = {
  youtube: 'https://console.cloud.google.com/apis/credentials',
  tiktok: 'https://developers.tiktok.com/apps/',
  facebook: 'https://developers.facebook.com/apps/',
  x: 'https://console.x.com/',
}

/// The file types each network's upload API takes.
export const SOCIAL_FILE_TYPES: Record<SocialNetwork, Readonly<Record<string, string>>> = {
  youtube: { mp4: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska' },
  tiktok: { mp4: 'video/mp4', mov: 'video/quicktime' },
  facebook: { mp4: 'video/mp4' },
  x: { mp4: 'video/mp4', mov: 'video/quicktime' },
}
export const socialFileType = (network: SocialNetwork, file: string): string | undefined =>
  SOCIAL_FILE_TYPES[network][file.slice(file.lastIndexOf('.') + 1).toLowerCase()]

/// `configured`: the developer app's keys are stored. `connected`: an account
/// is signed in.
export type SocialStatus = Record<SocialNetwork, { configured: boolean; connected: boolean }>

export interface SocialConnectRequest { network: SocialNetwork; clientId?: string; clientSecret?: string }

/// What a network says about the signed-in account when its form opens.
export interface SocialTarget {
  account?: string
  pages?: { id: string; name: string }[]
  tiktok?: { privacy: string[]; comment: boolean; duet: boolean; stitch: boolean; maxDurationS: number }
}

export interface SocialPostRequest {
  network: SocialNetwork
  jobId: string
  title: string
  text: string
  /// YouTube `privacyStatus` or TikTok `privacy_level`.
  privacy?: string
  pageId?: string
  madeForKids?: boolean
  allowComment?: boolean
  allowDuet?: boolean
  allowStitch?: boolean
  yourBrand?: boolean
  brandedContent?: boolean
}

/// `upload` and `processing` can be cancelled; at `posting` the network
/// already holds the post.
export interface SocialProgress { network: SocialNetwork; phase: 'upload' | 'processing' | 'posting'; progress?: number }

/// `pending`: the network accepted the video and was still processing it.
export interface SocialPostResult { url?: string; pending?: boolean }
