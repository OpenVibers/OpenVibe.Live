'use strict';
/**
 * The home headline is the AI's (the owner, 12-17 and 12-18: "fix the hero text on home page" / "still not fixed"): Live
 * #1464 swapped "Live streaming for <AI audience>" for a fixed sentence, so the fresh batch the slogan job writes every
 * day (GET /api/home/hero → slogans.audiences) had nowhere to show. The rotator needs #hero-rotate inside the tagline.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const home = fs.readFileSync(path.join(__dirname, '..', 'public', 'fragments', 'home.html'), 'utf8');
const tagline = (home.match(/<p class="hero-tagline">([\s\S]*?)<\/p>/) || [])[1] || '';
assert.ok(tagline, 'the home hero has its tagline');
assert.match(tagline, /id="hero-rotate"/, 'the tagline carries the rotating AI audience (#hero-rotate)');
assert.match(tagline, /^Live streaming for /, 'the tagline reads "Live streaming for <audience>"');
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
assert.match(app, /getElementById\('hero-rotate'\)/, 'the rotator fills #hero-rotate');
assert.match(app, /startHeroRotation\(_cleanAudiences\(data && data\.slogans && data\.slogans\.audiences\)\)/, 'with the AI audiences from /api/home/hero');
console.log('✓ hero AI headline: the tagline rotates the AI-written audiences');
