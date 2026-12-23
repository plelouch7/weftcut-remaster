import { expect, it, vi } from 'vitest'
import { createSocial } from './social'
import type { SocialPostRequest } from '../shared/social'

it('hands over only the file of a finished export, of a type the network takes', async () => {
  const post = vi.fn(async () => '{"pending":true}')
  const files: Record<string, string> = { film: '/exports/film.MOV', sound: '/exports/sound.wav' }
  const social = createSocial({
    keys: { load: () => ({}), set: () => {}, has: tag => tag === 'social-app:x' },
    exportedFile: id => { if (!files[id]) throw new Error('This export is not finished'); return files[id] },
    openUrl: async () => {}, emit: () => {},
  }, { Social: class { post = post } } as unknown as Parameters<typeof createSocial>[1])
  const request = (jobId: string): SocialPostRequest => ({ network: 'x', jobId, title: '', text: 'Words' })

  await expect(social.post(request('other'))).rejects.toThrow('not finished')
  await expect(social.post(request('sound'))).rejects.toThrow('does not take .wav files')
  expect(post).not.toHaveBeenCalled()
  expect(await social.post(request('film'))).toEqual({ pending: true })
  expect(post).toHaveBeenCalledWith(JSON.stringify(request('film')), '/exports/film.MOV', 'video/quicktime')
  expect(social.status().x).toEqual({ configured: true, connected: false })
})
