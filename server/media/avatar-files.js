'use strict';

const express = require('express');
const path = require('node:path');

// Map file extensions to forced image MIME types
const IMAGE_EXT_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml' };

// Serve avatar files (force image Content-Type, prevent XSS via spoofed extensions)
module.exports = function avatarFiles(directory) {
    return express.static(directory, {
        setHeaders: (res, filePath) => {
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Disposition', 'inline');
            const ext = path.extname(filePath).toLowerCase();
            if (IMAGE_EXT_MIME[ext]) res.setHeader('Content-Type', IMAGE_EXT_MIME[ext]);
        },
    });
};
