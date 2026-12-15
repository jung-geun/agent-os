---
title: 원격 VM (AWS·GCP·OpenStack)
nav_order: 31
---

# 원격 VM: 클라우드 VM 만들기와 연결
{: .no_toc }

AWS EC2, Google Compute Engine, OpenStack 계정을 연결해 VM을 만들거나 이미 있는 VM을 AgentOS의 SSH 서버로 연결한다. 이 Mac에서 VM을 띄울 수 없을 때 에이전트가 원격 VM에서 일하게 하는 방법이다. 제어판 → **원격 VM**(`/agent-settings/remote-vm`).
{: .fs-5 }

1. TOC
{:toc}

## 계정 연결
| 클라우드 | 필요한 것 |
|---|---|
| AWS | 액세스 키·비밀 키(선택: 세션 토큰), 리전 |
| GCP | 서비스 계정 JSON 키, zone (프로젝트는 키에서 읽음) |
| OpenStack | Keystone v3 주소(https), 비밀번호 또는 application credential |

비밀값은 직접 넣거나 [비밀값 참조](secret-refs.md)(`keychain:`, `op://` 등)로 넣는다. 화면과 기록에는 "설정됨"만 나온다. 클라우드 SDK 없이 공식 REST API(AWS SigV4, GCP OAuth JWT, Keystone)를 직접 부른다.

## VM 만들기
1. 공식 이미지(Ubuntu 24.04/22.04, Debian 12 등)와 크기, 디스크를 고른다.
2. SSH(22번)는 지정한 IPv4 CIDR에서만 열린다. 기본 제안은 이 Mac의 공인 IP/32이고, /8보다 넓은 범위는 거부한다.
3. AgentOS SSH 키의 공개키만 클라우드에 올린다. cloud-init user-data는 선택이다.
4. 과금 경고를 확인해야 만들어진다. 계정당 기본 5대까지.

## 연결
- 콘솔 출력(AWS GetConsoleOutput, GCP 직렬 포트, OpenStack 콘솔 로그)에서 cloud-init이 찍은 SSH 호스트 키를 읽어 실제 서버 키와 맞으면 자동으로 고정한다. 못 읽으면 지문을 보여 주고 소유자가 확인한다. 다르면 거부한다.
- 연결된 VM은 기존 SSH 서버 목록에 들어가 에이전트가 쓴다.

## 에이전트 `remote_vm` 도구
`list`, `status`, `start`, `stop`만 있다(AgentOS가 만들었거나 연결한 VM만). 만들기·삭제는 소유자만 웹에서 한다.

{: .note }
> OpenStack 플로팅 IP는 자동으로 붙이지 않는다. 연결은 IPv4만 지원한다.
