/**
 * 专题 → 配套学习资源的映射。
 * 目的：读者看完一个专题的零散笔记后，知道去哪按顺序补系统课程、去哪查命令。
 * 只放真实存在的课程 id（src/data/courses.ts）与速查表 slug（src/content/sheets 下文件去 .md）。
 */
export type RelatedSheet = { label: string; slug: string };
export type Related = { courses?: string[]; sheets?: RelatedSheet[] };

export const RELATED: Record<string, Related> = {
  starter: {
    courses: ['linux', 'python'],
    sheets: [
      { label: 'Linux 日常命令', slug: 'linux-daily-commands' },
      { label: '排障命令', slug: 'linux/troubleshooting' },
    ],
  },
  linux: {
    courses: ['linux', 'shell'],
    sheets: [
      { label: 'Linux 日常命令', slug: 'linux-daily-commands' },
      { label: 'systemd', slug: 'linux/systemd' },
      { label: 'journalctl', slug: 'linux/journalctl' },
    ],
  },
  windows: {
    courses: ['troubleshooting'],
    sheets: [{ label: '排障命令', slug: 'linux/troubleshooting' }],
  },
  network: {
    courses: ['network', 'network-advanced'],
    sheets: [
      { label: '网络排障', slug: 'network-diagnose' },
      { label: 'tcpdump', slug: 'network/tcpdump' },
      { label: 'iptables', slug: 'network/firewall' },
    ],
  },
  shell: {
    courses: ['shell', 'linux'],
    sheets: [
      { label: 'awk', slug: 'linux/awk' },
      { label: 'sed', slug: 'linux/sed' },
    ],
  },
  monitor: {
    courses: ['observability'],
    sheets: [
      { label: 'PromQL', slug: 'monitor/promql' },
      { label: 'Alertmanager', slug: 'monitor/alertmanager' },
      { label: 'Loki', slug: 'monitor/loki' },
    ],
  },
  'sre-cloud': {
    courses: ['cloud-native', 'k8s-ops'],
    sheets: [
      { label: 'kubectl', slug: 'kubernetes/kubectl' },
      { label: 'K8s 排障', slug: 'kubernetes/troubleshooting' },
    ],
  },
  virtual: {
    courses: ['docker', 'k8s-ops'],
    sheets: [{ label: 'Docker', slug: 'container/docker' }],
  },
  devops: {
    courses: ['cloud-native'],
    sheets: [
      { label: 'GitHub Actions', slug: 'devops/github-actions' },
      { label: 'Ansible', slug: 'automation/ansible' },
      { label: 'Terraform', slug: 'devops/terraform' },
    ],
  },
  db: {
    courses: ['mysql'],
    sheets: [
      { label: 'MySQL', slug: 'data/mysql' },
      { label: 'MySQL 排障', slug: 'data/mysql-troubleshooting' },
      { label: 'PostgreSQL', slug: 'data/postgresql' },
    ],
  },
  security: {
    courses: ['security-basics', 'pentest'],
    sheets: [
      { label: 'SSH', slug: 'security/ssh' },
      { label: 'OpenSSL', slug: 'security/openssl' },
      { label: '主机加固', slug: 'security/linux-hardening' },
    ],
  },
  fullstack: {
    courses: ['frontend', 'vue3', 'javascript'],
    sheets: [
      { label: 'HTTP', slug: 'network/http' },
      { label: 'Git', slug: 'dev/git' },
    ],
  },
  lab: {
    courses: ['linux', 'docker'],
    sheets: [{ label: 'Docker', slug: 'container/docker' }],
  },
  project: {
    courses: ['pm', 'architect', 'tech-lead'],
    sheets: [{ label: 'Git 进阶', slug: 'dev/git-advanced' }],
  },
  tools: {
    courses: ['troubleshooting'],
    sheets: [{ label: '排障命令', slug: 'linux/troubleshooting' }],
  },
  interview: {
    courses: ['pm', 'architect', 'tech-lead'],
  },
  storage: {
    courses: ['linux', 'k8s-ops'],
    sheets: [
      { label: 'RAID', slug: 'storage/raid' },
      { label: 'Ceph', slug: 'storage/ceph' },
      { label: 'K8s 存储', slug: 'kubernetes/storage' },
    ],
  },
  service: {
    courses: ['middleware'],
    sheets: [
      { label: 'Nginx', slug: 'service/nginx' },
      { label: 'Kafka', slug: 'service/kafka' },
      { label: 'Istio', slug: 'service/istio' },
    ],
  },
  k8s: {
    courses: ['kubernetes', 'k8s-ops'],
    sheets: [
      { label: 'kubectl', slug: 'kubernetes/kubectl' },
      { label: 'HPA', slug: 'kubernetes/hpa' },
      { label: 'Velero', slug: 'kubernetes/velero' },
    ],
  },
  golang: {
    courses: ['golang', 'architect'],
    sheets: [{ label: 'gRPC', slug: 'service/grpc' }],
  },
  cert: {
    courses: ['network-advanced', 'security-basics'],
  },
  'ai-infra': {
    courses: ['bigdata', 'observability'],
    sheets: [
      { label: 'OpenTelemetry', slug: 'monitor/otel' },
      { label: 'ClickHouse', slug: 'data/clickhouse' },
    ],
  },
};

/** 课程 → 延伸阅读：对应专题页 + 该课最该配的速查表。 */
export const COURSE_RELATED: Record<string, { topic?: string; sheets?: RelatedSheet[] }> = {
  linux: { topic: 'linux', sheets: [{ label: 'Linux 日常命令', slug: 'linux-daily-commands' }, { label: '排障命令', slug: 'linux/troubleshooting' }] },
  python: { topic: 'starter', sheets: [{ label: '正则', slug: 'dev/regex' }] },
  network: { topic: 'network', sheets: [{ label: 'tcpdump', slug: 'network/tcpdump' }, { label: 'iptables', slug: 'network/firewall' }] },
  shell: { topic: 'shell', sheets: [{ label: 'awk', slug: 'linux/awk' }, { label: 'sed', slug: 'linux/sed' }] },
  docker: { topic: 'virtual', sheets: [{ label: 'Docker', slug: 'container/docker' }] },
  mysql: { topic: 'db', sheets: [{ label: 'MySQL', slug: 'data/mysql' }, { label: 'MySQL 排障', slug: 'data/mysql-troubleshooting' }] },
  kubernetes: { topic: 'k8s', sheets: [{ label: 'kubectl', slug: 'kubernetes/kubectl' }, { label: 'HPA', slug: 'kubernetes/hpa' }] },
  observability: { topic: 'monitor', sheets: [{ label: 'PromQL', slug: 'monitor/promql' }, { label: 'Alertmanager', slug: 'monitor/alertmanager' }] },
  'security-basics': { topic: 'security', sheets: [{ label: 'SSH', slug: 'security/ssh' }, { label: '主机加固', slug: 'security/linux-hardening' }] },
  troubleshooting: { topic: 'linux', sheets: [{ label: '排障命令', slug: 'linux/troubleshooting' }, { label: '网络排障', slug: 'network-diagnose' }] },
  'cloud-native': { topic: 'sre-cloud', sheets: [{ label: 'GitHub Actions', slug: 'devops/github-actions' }, { label: 'Argo Workflows', slug: 'devops/argo' }] },
  'network-advanced': { topic: 'network', sheets: [{ label: 'iptables', slug: 'network/firewall' }, { label: 'Wireshark', slug: 'network/wireshark' }] },
  'k8s-ops': { topic: 'k8s', sheets: [{ label: 'K8s 排障', slug: 'kubernetes/troubleshooting' }, { label: 'Velero', slug: 'kubernetes/velero' }] },
  middleware: { topic: 'service', sheets: [{ label: 'Nginx', slug: 'service/nginx' }, { label: 'Kafka', slug: 'service/kafka' }] },
  c: { topic: 'lab', sheets: [{ label: 'Git', slug: 'dev/git' }] },
  cpp: { topic: 'lab', sheets: [{ label: 'Git 进阶', slug: 'dev/git-advanced' }] },
  golang: { topic: 'golang', sheets: [{ label: 'gRPC', slug: 'service/grpc' }] },
  javascript: { topic: 'fullstack', sheets: [{ label: 'HTTP', slug: 'network/http' }] },
  vue3: { topic: 'fullstack', sheets: [{ label: 'HTTP', slug: 'network/http' }] },
  frontend: { topic: 'fullstack', sheets: [{ label: 'Git', slug: 'dev/git' }] },
  bigdata: { topic: 'ai-infra', sheets: [{ label: 'ClickHouse', slug: 'data/clickhouse' }] },
  pentest: { topic: 'security', sheets: [{ label: '主机加固', slug: 'security/linux-hardening' }, { label: 'SSH', slug: 'security/ssh' }] },
  pm: { topic: 'project', sheets: [{ label: 'Git 进阶', slug: 'dev/git-advanced' }] },
  architect: { topic: 'project', sheets: [{ label: 'Terraform', slug: 'devops/terraform' }] },
  'tech-lead': { topic: 'project', sheets: [{ label: 'GitHub Actions', slug: 'devops/github-actions' }] },
};
