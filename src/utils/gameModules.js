// 游戏加密模块（xyzw/game-defines + cocos2d-js-min + xyzw/index）体积约 4MB，
// 仅供微信扫码导入（WxQrcodeForm / wxqrcode-mobile）使用。
// 统一惰性加载，避免静态 import 打进应用入口拖慢移动端首屏。
let gameModulesPromise = null;

export function ensureGameModules() {
  if (!gameModulesPromise) {
    gameModulesPromise = (async () => {
      // 加载顺序很重要：必须先 game-defines.js，再 cocos2d-js-min.js，最后 index.js
      await import("@/xyzw/game-defines.js");
      await import("@/xyzw/cocos2d-js-min.js");
      await import("@/xyzw/index.js");
    })().catch((error) => {
      // 失败后允许重试
      gameModulesPromise = null;
      throw error;
    });
  }
  return gameModulesPromise;
}
