// `node --import ./test/shims/register.mjs --test ...`: installs the resolve hooks above.
import { register } from 'node:module'

register('./hooks.mjs', import.meta.url)
