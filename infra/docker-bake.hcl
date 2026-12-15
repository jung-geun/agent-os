group "default" {
  targets = ["agent", "mem0"]
}

target "agent" {
  context = "."
  dockerfile = "infra/agent.Dockerfile"
  platforms = ["linux/arm64"]
  tags = ["agent-os-agent:0.1.0"]
}

target "mem0" {
  context = "."
  dockerfile = "infra/mem0/Dockerfile"
  platforms = ["linux/arm64"]
  tags = ["agent-os-mem0:0.1.0"]
}

group "screen" {
  targets = ["desktop-gui"]
}

target "desktop-gui" {
  context = "."
  dockerfile = "infra/desktop/desktop.Dockerfile"
  platforms = ["linux/arm64"]
  tags = ["agent-os-desktop-gui:0.1.0"]
}


group "computer" {
  targets = ["linux-computer"]
}

target "linux-computer" {
  context = "."
  dockerfile = "infra/desktop/computer.Dockerfile"
  platforms = ["linux/arm64", "linux/amd64"]
  tags = ["agent-os-linux-computer:0.1.0"]
}
