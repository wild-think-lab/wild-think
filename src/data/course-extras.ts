/**
 * 课程补充说明：开工前需要准备什么、学完建议接哪门。
 * key 为 COURSES 里的 id。
 */
export type CourseExtra = {
  /** 开工前：环境、前置知识、要不要花钱 */
  need: string;
  /** 学完接着学哪门（COURSES 的 id） */
  next?: string;
};

export const COURSE_EXTRAS: Record<string, CourseExtra> = {
  linux: {
    need: '一台能快照回滚的虚拟机（2C2G 够用），装任意一个主流发行版；不需要额外付费服务。',
    next: 'shell',
  },
  python: {
    need: '一台装好系统、能上网的电脑即可；Python 3.10+ 用系统包管理器或官网安装，不要求会编程。',
    next: 'golang',
  },
  network: {
    need: '两台能互 ping 的虚拟机，或一台虚拟机加宿主机；抓包工具用 tcpdump / Wireshark，都免费。',
    next: 'network-advanced',
  },
  shell: {
    need: '会基本的 Linux 命令（cd、ls、cat、grep）；如果不会，先读 Linux 课前八章。',
    next: 'troubleshooting',
  },
  docker: {
    need: '一台 4G 内存以上的 Linux 机器或云主机；本地 Windows/macOS 也可以，但网络部分与线上会有差异。',
    next: 'kubernetes',
  },
  mysql: {
    need: '本地装一个 MySQL 8（容器起也行）；需要能自己造测试数据，会写基本 SQL。',
    next: 'middleware',
  },
  kubernetes: {
    need: '4C8G 以上机器，或用 kind / minikube 在本机起单节点集群；先学过容器基础会顺很多。',
    next: 'k8s-ops',
  },
  observability: {
    need: '一台能跑 Prometheus + Grafana 的机器（4G 内存起）；需要有一两个可被采集的服务。',
    next: 'troubleshooting',
  },
  'security-basics': {
    need: '只在自己的虚拟机或授权靶机上练习；准备一台可回滚的系统快照，加固练废了能还原。',
    next: 'pentest',
  },
  troubleshooting: {
    need: '一台能随意折腾的 Linux 机器，最好能人为制造故障（占满磁盘、杀掉进程、改坏配置）。',
    next: 'observability',
  },
  'cloud-native': {
    need: '一个能开虚拟机的云账号（有免费额度即可）或本地虚拟化环境；会 Docker 基础。',
    next: 'k8s-ops',
  },
  'network-advanced': {
    need: '会用 Linux 配 IP 与路由；实验用 Linux 做软路由即可，不需要真实交换机（有则更好）。',
    next: 'k8s-ops',
  },
  'k8s-ops': {
    need: '一个能跑 K8s 的环境（单节点也行）；已经理解 Pod / Deployment / Service 是什么。',
    next: 'cloud-native',
  },
  middleware: {
    need: '一台 4G 内存机器，能起 Redis / MQ 这类中间件；会基本的服务部署与查日志。',
    next: 'observability',
  },
  c: {
    need: 'Linux 上装好 gcc 与 gdb（`build-essential`），会用命令行编译一个文件即可开始。',
    next: 'cpp',
  },
  cpp: {
    need: '会 C 的指针与基本语法；装好 g++ 与 CMake，能编译多文件项目。',
    next: 'golang',
  },
  golang: {
    need: '装 Go 1.22+，会任意一门语言的变量与函数；不需要先学 C。',
    next: 'kubernetes',
  },
  javascript: {
    need: '装 Node.js LTS 与一个编辑器；浏览器用 Chrome 或 Edge，方便看控制台。',
    next: 'vue3',
  },
  vue3: {
    need: '会 JavaScript 基础（变量、函数、数组方法）；装 Node.js 20+，用 Vite 起项目。',
    next: 'frontend',
  },
  frontend: {
    need: '会 HTML/CSS 与 JS；装 Node.js，需要一个能开浏览器的开发环境。',
    next: 'vue3',
  },
  bigdata: {
    need: '8G 内存以上的机器（或云主机），组件多、内存吃紧；会 Linux 与一门编程语言。',
    next: 'python',
  },
  pentest: {
    need: '只在授权靶场（自建或公开练习平台）里操作；本地用 Kali 虚拟机，不要碰任何未授权系统。',
    next: 'security-basics',
  },
  pm: {
    need: '不需要写代码；准备一个你熟悉的真实项目当案例，边学边套。',
    next: 'architect',
  },
  architect: {
    need: '有至少一个完整项目的经验（从设计到上线）；需要能画出你负责过的系统架构图。',
    next: 'tech-lead',
  },
  'tech-lead': {
    need: '带过人或即将带人；准备一个正在进行的团队协作场景，用来对照文中的做法。',
    next: 'architect',
  },
};
