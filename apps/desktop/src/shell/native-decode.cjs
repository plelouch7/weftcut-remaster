// The decode addon without its shared-texture lane. A WebView2 page cannot
// receive a texture from another process, and the decode resolvers try only the
// lanes `capabilities` names, so `d3d11va-copy` takes its place.
const addon = require('./addon.cjs')

module.exports = { ...addon, capabilities: () => addon.capabilities().filter(lane => lane !== 'd3d11va') }
