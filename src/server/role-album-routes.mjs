import {httpError} from './security.mjs';

export function createRoleAlbumRoutes({book, writeJson}) {
  return (req, res, url, pathname) => {
    const route = /^\/conversations\/([^/]+)\/album$/.exec(pathname);
    if (!route) return false;
    if (req.method !== 'GET') {
      res.setHeader('allow', 'GET');
      throw httpError(405, 'METHOD_NOT_ALLOWED', '相册只支持 GET');
    }
    const params = url.searchParams;
    const fields = ['characterId', 'cursor', 'limit'];
    if ([...params.keys()].some(key => !fields.includes(key) || params.getAll(key).length !== 1)) {
      throw httpError(400, 'INVALID_ALBUM_QUERY', '相册查询参数无效');
    }
    let conversationId;
    try { conversationId = decodeURIComponent(route[1]); }
    catch { throw httpError(400, 'INVALID_ALBUM_QUERY', '会话标识编码无效'); }

    const album = book.getRoleAlbum({
      conversationId,
      characterId:params.get('characterId'),
      limit:params.get('limit') ?? undefined,
      cursor:params.get('cursor')
    });
    writeJson(res, 200, album);
    return true;
  };
}
