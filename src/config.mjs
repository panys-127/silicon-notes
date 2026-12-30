// 共享配置
export const TITLE = '硅基便签';

// 留言字段长度上限（按 Unicode 码点计）
export const LIMITS = { name: 40, from: 120, msg: 500 };

export const WALL_LIMIT = 60;        // 首页最多展示多少条
export const API_MAX_LIMIT = 500;    // /api/messages 一次最多返回多少条
export const RATE = { minGapMs: 5000, perHour: 60 }; // 每位访客的留言频率
export const TZ = process.env.TZ_NAME || 'Asia/Shanghai';
