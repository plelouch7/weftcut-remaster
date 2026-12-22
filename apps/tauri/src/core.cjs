// The core addon without its Motif texture pools, for the reason
// native-decode.cjs gives: with none, Motifs travel as bitmaps and files.
const addon = require('./addon.cjs')

for (const name of ['MotifGpuPool', 'MotifTextureEncoder', 'MotifMarkerReader']) delete addon[name]
module.exports = require('./addon.cjs')
