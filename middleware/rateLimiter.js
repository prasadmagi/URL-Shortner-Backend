const rateLimitMap = new Map();

const rateLimiter = (windowSeconds = 60, maxRequests = 5) => {
  return async (req, res, next) => {
    const ip = req.ip || req.headers["x-forwarded-for"] || "unknown";
    const now = Date.now();
    
    if (!rateLimitMap.has(ip)) {
      rateLimitMap.set(ip, { count: 1, resetTime: now + windowSeconds * 1000 });
    } else {
      const data = rateLimitMap.get(ip);
      if (now > data.resetTime) {
        data.count = 1;
        data.resetTime = now + windowSeconds * 1000;
      } else {
        data.count++;
      }
      rateLimitMap.set(ip, data);
    }
    
    const current = rateLimitMap.get(ip).count;

    res.setHeader("X-RateLimit-Limit", maxRequests);
    res.setHeader("X-RateLimit-Remaining", Math.max(0, maxRequests - current));

    if (current > maxRequests) {
      return res.status(429).json({
        error: "Too many requests. Please try again later.",
      });
    }

    next();
  };
};

module.exports = { rateLimiter };