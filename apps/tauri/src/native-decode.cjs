// The decode addon without its shared-texture lane. A WebView2 page cannot
// receive a texture from another process, and the decode resolvers try only the
// lanes `capabilities` names, so previews decode in the page or by the byte lane.
const addon = require('./addon.cjs')

module.exports = { ...addon, capabilities: () => addon.capabilities().filter(lane => lane !== 'd3d11va') }
