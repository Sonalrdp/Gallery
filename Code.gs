/**
 * Google Apps Script Web App Backend for Drive Media Vault
 *
 * Deploy as Web App:
 *   - Execute as: Me (your Google account)
 *   - Who has access: Anyone
 */

var AUTH_SALT = 'drive-vault-2026:';
// Salted SHA-256 hex digest of the login password (never stored in plaintext)
var AUTH_HASH = '883975cb2011f8cf894a03f250dd54d662b72697c30e6ae66ec5a9ae0226660a';

// Default Google Drive folder URL (used if client does not pass folderUrl)
var DEFAULT_FOLDER_URL = 'https://drive.google.com/drive/folders/1a9Jsdl6KL6u23cExd3FJGl2OCkplF-ir?usp=drive_link';

var DEFAULT_PAGE_SIZE = 150;
var MAX_PROXY_BYTES = 10 * 1024 * 1024; // 10 MB limit for fallback blob proxy

function doGet() {
  return jsonResponse({
    ok: true,
    service: 'Drive Media Vault API',
    status: 'ready',
    message: 'Send POST requests (Content-Type: text/plain) with action: verify | list | upload | createFolder | renameFolder | getMediaData'
  });
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse({ ok: false, code: 'BAD_REQUEST', error: 'Empty request payload.' });
    }

    var payload = JSON.parse(e.postData.contents);
    var action = String(payload.action || '').trim();
    var authHash = String(payload.authHash || '').trim().toLowerCase();

    if (!constantTimeEquals(authHash, AUTH_HASH)) {
      return jsonResponse({
        ok: false,
        code: 'UNAUTHORIZED',
        error: 'Invalid access password.'
      });
    }

    if (action === 'verify') {
      return handleVerify(payload);
    }

    if (action === 'list') {
      return handleList(payload);
    }

    if (action === 'upload') {
      return handleUpload(payload);
    }

    if (action === 'createFolder') {
      return handleCreateFolder(payload);
    }

    if (action === 'renameFolder') {
      return handleRenameFolder(payload);
    }

    if (action === 'getMediaData') {
      return handleGetMediaData(payload);
    }

    return jsonResponse({
      ok: false,
      code: 'UNKNOWN_ACTION',
      error: 'Unsupported action: ' + action
    });
  } catch (err) {
    return jsonResponse({
      ok: false,
      code: 'SERVER_ERROR',
      error: err && err.message ? err.message : 'Unexpected Apps Script error.'
    });
  }
}

function handleVerify(payload) {
  var folderId = extractFolderId(payload.folderUrl || DEFAULT_FOLDER_URL);
  if (!folderId) {
    return jsonResponse({
      ok: false,
      code: 'INVALID_FOLDER_URL',
      error: 'Please enter a valid Google Drive folder URL or folder ID.'
    });
  }

  var folder = getFolderSafe(folderId);
  return jsonResponse({
    ok: true,
    folderId: folderId,
    folderName: folder.getName()
  });
}

function handleList(payload) {
  var folderId = extractFolderId(
    payload.folderId || payload.folderUrl || DEFAULT_FOLDER_URL
  );
  if (!folderId) {
    return jsonResponse({
      ok: false,
      code: 'INVALID_FOLDER_URL',
      error: 'Invalid Google Drive folder URL or ID.'
    });
  }

  var folder = getFolderSafe(folderId);
  var pageSize = Math.min(Math.max(Number(payload.pageSize) || DEFAULT_PAGE_SIZE, 10), 300);
  var pageToken = payload.pageToken ? String(payload.pageToken) : '';

  var folders = [];
  if (!pageToken) {
    var folderIter = folder.getFolders();
    while (folderIter.hasNext()) {
      var sub = folderIter.next();
      if (sub.isTrashed()) {
        continue;
      }
      folders.push(serializeDriveFolder(sub));
    }
    folders.sort(function (a, b) {
      return String(a.name).localeCompare(String(b.name));
    });
  }

  var iterator = pageToken
    ? DriveApp.continueFileIterator(pageToken)
    : folder.getFiles();

  var files = [];
  var scanned = 0;

  while (iterator.hasNext() && scanned < pageSize) {
    var file = iterator.next();
    scanned += 1;

    if (file.isTrashed()) {
      continue;
    }

    var mimeType = file.getMimeType() || '';
    if (!isSupportedMedia(mimeType)) {
      continue;
    }

    files.push(serializeDriveFile(file));
  }

  var nextPageToken = iterator.hasNext() ? iterator.getContinuationToken() : null;

  return jsonResponse({
    ok: true,
    folderId: folderId,
    folderName: folder.getName(),
    folders: folders,
    files: files,
    nextPageToken: nextPageToken
  });
}

function handleCreateFolder(payload) {
  var parentId = extractFolderId(
    payload.parentFolderId || payload.folderId || payload.folderUrl || DEFAULT_FOLDER_URL
  );
  if (!parentId) {
    return jsonResponse({
      ok: false,
      code: 'INVALID_FOLDER_URL',
      error: 'Invalid parent Drive folder ID.'
    });
  }

  var name = String(payload.name || '').trim();
  if (!name || name.length > 200) {
    return jsonResponse({
      ok: false,
      code: 'INVALID_FOLDER_NAME',
      error: 'Enter a valid folder name (1-200 characters).'
    });
  }

  var parent = getFolderSafe(parentId);
  var created = parent.createFolder(name);

  return jsonResponse({
    ok: true,
    folder: serializeDriveFolder(created)
  });
}

function handleRenameFolder(payload) {
  var targetId = extractFolderId(payload.targetFolderId || payload.folderId);
  if (!targetId) {
    return jsonResponse({
      ok: false,
      code: 'INVALID_FOLDER_URL',
      error: 'Invalid folder ID.'
    });
  }

  var name = String(payload.name || '').trim();
  if (!name || name.length > 200) {
    return jsonResponse({
      ok: false,
      code: 'INVALID_FOLDER_NAME',
      error: 'Enter a valid folder name (1-200 characters).'
    });
  }

  var folder = getFolderSafe(targetId);
  folder.setName(name);

  return jsonResponse({
    ok: true,
    folder: serializeDriveFolder(folder)
  });
}

function handleUpload(payload) {
  var folderId = extractFolderId(
    payload.targetFolderId || payload.folderId || payload.folderUrl || DEFAULT_FOLDER_URL
  );
  if (!folderId) {
    return jsonResponse({
      ok: false,
      code: 'INVALID_FOLDER_URL',
      error: 'Invalid Google Drive folder URL or ID.'
    });
  }

  var fileName = String(payload.fileName || '').trim();
  var mimeType = String(payload.mimeType || 'application/octet-stream').trim();
  var base64Data = String(payload.base64Data || '').trim();

  if (!fileName || !base64Data) {
    return jsonResponse({
      ok: false,
      code: 'INVALID_UPLOAD',
      error: 'Missing fileName or file content.'
    });
  }

  if (!isSupportedMedia(mimeType)) {
    return jsonResponse({
      ok: false,
      code: 'UNSUPPORTED_TYPE',
      error: 'Only image, video, and audio files are allowed.'
    });
  }

  var folder = getFolderSafe(folderId);
  var decodedBytes = Utilities.base64Decode(base64Data);
  var blob = Utilities.newBlob(decodedBytes, mimeType, fileName);
  var createdFile = folder.createFile(blob);

  return jsonResponse({
    ok: true,
    file: serializeDriveFile(createdFile)
  });
}

function handleGetMediaData(payload) {
  var fileId = String(payload.fileId || '').trim();
  if (!fileId) {
    return jsonResponse({ ok: false, code: 'BAD_REQUEST', error: 'Missing fileId.' });
  }

  var file = DriveApp.getFileById(fileId);
  var preferThumbnail = Boolean(payload.preferThumbnail);
  var size = file.getSize();

  if (preferThumbnail || size > MAX_PROXY_BYTES) {
    try {
      var thumbBlob = file.getThumbnail();
      if (thumbBlob) {
        return jsonResponse({
          ok: true,
          mimeType: thumbBlob.getContentType() || 'image/png',
          base64Data: Utilities.base64Encode(thumbBlob.getBytes())
        });
      }
    } catch (thumbErr) {
      // Fall through to full blob if within size limit
    }
  }

  if (size > MAX_PROXY_BYTES) {
    return jsonResponse({
      ok: false,
      code: 'FILE_TOO_LARGE',
      error: 'File exceeds 10 MB direct fallback limit.'
    });
  }

  var blob = file.getBlob();
  return jsonResponse({
    ok: true,
    mimeType: file.getMimeType(),
    base64Data: Utilities.base64Encode(blob.getBytes())
  });
}

function serializeDriveFolder(folder) {
  return {
    id: folder.getId(),
    name: folder.getName(),
    createdTime: folder.getDateCreated() ? folder.getDateCreated().toISOString() : ''
  };
}

function serializeDriveFile(file) {
  var id = file.getId();
  return {
    id: id,
    name: file.getName(),
    mimeType: file.getMimeType(),
    size: file.getSize(),
    createdTime: file.getDateCreated() ? file.getDateCreated().toISOString() : '',
    thumbnailLink: 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(id) + '&sz=w640',
    fullImageLink: 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(id) + '&sz=w2048',
    webContentLink: 'https://drive.google.com/uc?export=download&id=' + encodeURIComponent(id),
    previewLink: 'https://drive.google.com/file/d/' + encodeURIComponent(id) + '/preview',
    viewLink: 'https://drive.google.com/file/d/' + encodeURIComponent(id) + '/view'
  };
}

function getFolderSafe(folderId) {
  try {
    return DriveApp.getFolderById(folderId);
  } catch (err) {
    throw new Error(
      'Unable to access Drive folder "' +
        folderId +
        '". Verify the folder URL and ensure the Apps Script owner has access.'
    );
  }
}

function extractFolderId(input) {
  if (!input) return '';
  var raw = String(input).trim();
  if (!raw) return '';

  // Matches /folders/<id>
  var folderMatch = raw.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (folderMatch && folderMatch[1]) {
    return folderMatch[1];
  }

  // Matches ?id=<id> or &id=<id>
  var idParamMatch = raw.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (idParamMatch && idParamMatch[1]) {
    return idParamMatch[1];
  }

  // Raw Drive folder ID
  if (/^[a-zA-Z0-9_-]{10,}$/.test(raw)) {
    return raw;
  }

  return '';
}

function isSupportedMedia(mimeType) {
  return (
    mimeType.indexOf('image/') === 0 ||
    mimeType.indexOf('video/') === 0 ||
    mimeType.indexOf('audio/') === 0
  );
}

function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  var diff = 0;
  for (var i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}

/**
 * Optional utility: Run this inside the Apps Script Editor if you ever want to
 * compute a new salted SHA-256 hash for AUTH_HASH.
 */
function generatePasswordHash() {
  var newPassword = 'REPLACE_WITH_NEW_PASSWORD';
  var bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    AUTH_SALT + newPassword,
    Utilities.Charset.UTF_8
  );
  var hex = bytes
    .map(function (b) {
      var v = (b < 0 ? b + 256 : b).toString(16);
      return v.length === 1 ? '0' + v : v;
    })
    .join('');
  Logger.log('AUTH_HASH = ' + hex);
}
