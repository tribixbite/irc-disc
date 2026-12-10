import http from 'http';
import { timingSafeEqual } from 'node:crypto';
import { logger } from './logger';
import { MetricsCollector } from './metrics';
import { readPackageVersion } from './version';

/**
 * Read-only HTTP endpoint for bridge metrics.
 *
 * Binds to loopback by default; set `metrics.host` (e.g. '0.0.0.0') to expose it, ideally
 * together with a bearer token (`metrics.token` or METRICS_TOKEN). `/health` never
 * requires the token so container/orchestrator health checks keep working. No CORS
 * headers are sent: browsers on other origins cannot read the responses.
 */
export class MetricsServer {
  private server: http.Server | null = null;
  private metricsCollector: MetricsCollector;
  private port: number;
  private host: string;
  private token: string | undefined;

  constructor(metricsCollector: MetricsCollector, port: number = 3001, host: string = '127.0.0.1', token?: string) {
    this.metricsCollector = metricsCollector;
    this.port = port;
    this.host = host;
    this.token = token || undefined;
  }

  /** Constant-time check of the `Authorization: Bearer <token>` header. */
  private isAuthorized(req: http.IncomingMessage): boolean {
    if (!this.token) return true;
    const header = req.headers.authorization ?? '';
    const expected = Buffer.from(`Bearer ${this.token}`);
    const actual = Buffer.from(header);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  start(): void {
    this.server = http.createServer((req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { Allow: 'GET' });
        res.end();
        return;
      }

      const url = (req.url || '').split('?')[0];

      if (url !== '/health' && !this.isAuthorized(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      try {
        switch (url) {
          case '/health':
            this.handleHealth(res);
            break;
          case '/metrics':
            this.handleMetrics(res);
            break;
          case '/metrics/prometheus':
            this.handlePrometheusMetrics(res);
            break;
          case '/metrics/summary':
            this.handleSummary(res);
            break;
          case '/metrics/detailed':
            this.handleDetailed(res);
            break;
          case '/metrics/recent':
            this.handleRecent(res);
            break;
          default:
            this.handle404(res);
        }
      } catch (error) {
        logger.error('Error handling metrics request:', error);
        this.handleError(res, error);
      }
    });

    this.server.listen(this.port, this.host, () => {
      const base = `http://${this.host.includes(':') ? `[${this.host}]` : this.host}:${this.port}`;
      logger.info(`Metrics server listening on ${base} (${this.token ? 'bearer token required' : 'no token'})`);
      logger.info(`Endpoints: ${base}/health, /metrics, /metrics/prometheus, /metrics/summary, /metrics/detailed, /metrics/recent`);
      if (!this.token && !['127.0.0.1', '::1', 'localhost'].includes(this.host)) {
        logger.warn('Metrics server is reachable beyond loopback without a token; set metrics.token or METRICS_TOKEN');
      }
    });

    this.server.on('error', (error) => {
      logger.error('Metrics server error:', error);
    });
  }

  stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
      logger.info('Metrics server stopped');
    }
  }

  private handleHealth(res: http.ServerResponse): void {
    const health = {
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      memory: process.memoryUsage(),
      version: readPackageVersion()
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(health, null, 2));
  }

  private handleMetrics(res: http.ServerResponse): void {
    const summary = this.metricsCollector.getSummary();
    const recent = this.metricsCollector.getRecentActivity();

    const metrics = {
      timestamp: new Date().toISOString(),
      summary,
      recent,
      endpoints: {
        detailed: '/metrics/detailed',
        prometheus: '/metrics/prometheus',
        recent: '/metrics/recent'
      }
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(metrics, null, 2));
  }

  private handlePrometheusMetrics(res: http.ServerResponse): void {
    const prometheusMetrics = this.metricsCollector.exportPrometheusMetrics();
    
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
    res.end(prometheusMetrics);
  }

  private handleSummary(res: http.ServerResponse): void {
    const summary = this.metricsCollector.getSummary();
    
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      timestamp: new Date().toISOString(),
      ...summary
    }, null, 2));
  }

  private handleDetailed(res: http.ServerResponse): void {
    const detailed = this.metricsCollector.getDetailedMetrics();
    
    // Report how many distinct users were seen, not who: the per-user identity sets and
    // per-user message counts stay in-process (top users are already in the summary).
    const { userActivity: _userActivity, ...rest } = detailed;
    const serializable = {
      ...rest,
      uniqueDiscordUsers: detailed.uniqueDiscordUsers.size,
      uniqueIRCUsers: detailed.uniqueIRCUsers.size,
      channelActivity: Object.fromEntries(detailed.channelActivity),
      timestamp: new Date().toISOString()
    };
    
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(serializable, null, 2));
  }

  private handleRecent(res: http.ServerResponse): void {
    const recent = this.metricsCollector.getRecentActivity();
    
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      timestamp: new Date().toISOString(),
      ...recent
    }, null, 2));
  }

  private handle404(res: http.ServerResponse): void {
    const notFound = {
      error: 'Not Found',
      message: 'Endpoint not found',
      availableEndpoints: [
        '/health',
        '/metrics',
        '/metrics/prometheus',
        '/metrics/summary',
        '/metrics/detailed',
        '/metrics/recent'
      ]
    };

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(notFound, null, 2));
  }

  private handleError(res: http.ServerResponse, _error: unknown): void {
    const errorResponse = {
      error: 'Internal Server Error',
      message: 'An error occurred while processing the request',
      timestamp: new Date().toISOString()
    };

    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(errorResponse, null, 2));
  }
}