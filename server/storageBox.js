import path from "node:path";
import SftpClient from "ssh2-sftp-client";

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    const err = new Error(`Missing ${name} in server environment (.env).`);
    err.status = 500;
    throw err;
  }
  return value;
}

export function storageBoxConfig() {
  return {
    host: requiredEnv("STORAGE_BOX_HOST"),
    username: requiredEnv("STORAGE_BOX_USER"),
    password: requiredEnv("STORAGE_BOX_PASSWORD"),
    port: Number(process.env.STORAGE_BOX_PORT || 22),
    uploadPath:
      process.env.STORAGE_BOX_UPLOAD_PATH ||
      "/datasets/3rdparty/domains/blackbook/parsed",
    downloadPath:
      process.env.STORAGE_BOX_DOWNLOAD_PATH ||
      "/datasets/3rdparty/domains/blackbook/raw",
  };
}

async function withSftp(fn) {
  const cfg = storageBoxConfig();
  const sftp = new SftpClient();
  try {
    await sftp.connect({
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      password: cfg.password,
      readyTimeout: 30000,
    });
    return await fn(sftp, cfg);
  } finally {
    try {
      await sftp.end();
    } catch {
      /* ignore disconnect errors */
    }
  }
}

function sanitizeRemoteName(name) {
  const base = path.posix.basename(String(name || "").replace(/\\/g, "/"));
  if (!base || base === "." || base === "..") {
    const err = new Error("Invalid file name.");
    err.status = 400;
    throw err;
  }
  return base;
}

async function listDirFiles(sftp, host, dirPath) {
  const exists = await sftp.exists(dirPath);
  if (!exists) {
    return { host, path: dirPath, files: [] };
  }
  if (exists === "-") {
    const err = new Error(`Not a directory: ${dirPath}`);
    err.status = 400;
    throw err;
  }
  const entries = await sftp.list(dirPath);
  const files = entries
    .filter((e) => e.type === "-" || e.type === "l")
    .map((e) => ({
      name: e.name,
      size: e.size,
      modifyTime: e.modifyTime,
      path: path.posix.join(dirPath, e.name),
    }))
    .sort((a, b) => String(b.modifyTime).localeCompare(String(a.modifyTime)));
  return { host, path: dirPath, files };
}

export async function listRawFiles() {
  return withSftp(async (sftp, cfg) =>
    listDirFiles(sftp, cfg.host, cfg.downloadPath)
  );
}

/** Delete every file in the raw download folder (not subdirectories). */
export async function deleteAllRawFiles() {
  return withSftp(async (sftp, cfg) => {
    const listing = await listDirFiles(sftp, cfg.host, cfg.downloadPath);
    const deleted = [];
    const failed = [];
    for (const file of listing.files) {
      const remotePath = path.posix.join(cfg.downloadPath, file.name);
      try {
        try {
          await sftp.delete(remotePath);
        } catch {
          await sftp.unlink(remotePath);
        }
        deleted.push(file.name);
        console.log(`storage: deleted raw file → ${remotePath}`);
      } catch (err) {
        failed.push({ name: file.name, error: err.message || "delete failed" });
      }
    }
    return {
      host: cfg.host,
      path: cfg.downloadPath,
      deletedCount: deleted.length,
      deleted,
      failed,
    };
  });
}

export async function listParsedFiles() {
  return withSftp(async (sftp, cfg) =>
    listDirFiles(sftp, cfg.host, cfg.uploadPath)
  );
}

export async function downloadRawFile(fileName, { deleteAfter = false } = {}) {
  const safeName = sanitizeRemoteName(fileName);
  return withSftp(async (sftp, cfg) => {
    const remotePath = path.posix.join(cfg.downloadPath, safeName);
    const exists = await sftp.exists(remotePath);
    if (!exists || exists === "d") {
      const err = new Error(`File not found on storage box: ${safeName}`);
      err.status = 404;
      throw err;
    }
    const buffer = await sftp.get(remotePath);
    let deleted = false;
    if (deleteAfter) {
      try {
        await sftp.delete(remotePath);
        deleted = true;
      } catch (delErr) {
        // Fallback for some storage-box setups
        try {
          await sftp.unlink(remotePath);
          deleted = true;
        } catch {
          const err = new Error(
            `Downloaded but could not delete from storage box: ${safeName} (${delErr.message || "delete failed"})`
          );
          err.status = 500;
          throw err;
        }
      }
      const stillThere = await sftp.exists(remotePath);
      if (stillThere && stillThere !== "d") {
        const err = new Error(
          `Downloaded but file still present on storage box: ${safeName}`
        );
        err.status = 500;
        throw err;
      }
      console.log(`storage: deleted after download → ${remotePath}`);
    }
    return {
      fileName: safeName,
      remotePath,
      deleted,
      buffer: Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer),
    };
  });
}

export async function uploadParsedFile(fileName, buffer) {
  const safeName = sanitizeRemoteName(fileName);
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error("Empty file cannot be uploaded.");
    err.status = 400;
    throw err;
  }

  return withSftp(async (sftp, cfg) => {
    const remoteDir = cfg.uploadPath;
    const remotePath = path.posix.join(remoteDir, safeName);
    const dirExists = await sftp.exists(remoteDir);
    if (!dirExists) {
      await sftp.mkdir(remoteDir, true);
    }
    await sftp.put(buffer, remotePath);
    return {
      fileName: safeName,
      remotePath,
      host: cfg.host,
      uploadDir: remoteDir,
      size: buffer.length,
    };
  });
}
