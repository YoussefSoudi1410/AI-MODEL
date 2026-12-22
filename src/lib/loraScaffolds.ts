import type { DatasetItem, LoraTrainingConfig } from "../types/studio.ts";

export function buildTrainingConfigJson(config: LoraTrainingConfig, dataset: DatasetItem[]): string {
  return JSON.stringify(
    {
      schema_version: "1.0",
      project_name: config.projectName,
      base_model: config.baseModel,
      trigger_word: config.triggerWord,
      training: {
        resolution: config.resolution,
        lora_rank: config.loraRank,
        lora_alpha: config.loraAlpha,
        epochs: config.epochs,
        learning_rate: config.learningRate,
        batch_size: config.batchSize,
        gradient_accumulation_steps: config.gradientAccumulation,
        checkpoint_every_epochs: config.checkpointEveryEpochs,
        optimizer: config.optimizer,
        mixed_precision: config.mixedPrecision,
      },
      dataset: {
        image_count: dataset.length,
        valid_count: dataset.filter((d) => d.valid).length,
        items: dataset.map((d) => ({
          filename: d.name,
          width: d.width,
          height: d.height,
          caption: d.caption,
        })),
      },
    },
    null,
    2
  );
}

export function buildTrainLoraPython(config: LoraTrainingConfig): string {
  return `"""
Generative Art Studio — LoRA Fine-Tuning Scaffold (PyTorch + Hugging Face Diffusers)
Note: This script is a configurable training template generated from your studio settings.
Run on a local Windows/Linux workstation with a CUDA-compatible GPU (12GB+ VRAM recommended for SDXL).
"""

import json
import os
from pathlib import Path
import torch
from torch.utils.data import Dataset, DataLoader
from PIL import Image
from torchvision import transforms
from diffusers import StableDiffusionXLPipeline, StableDiffusionPipeline, DDPMScheduler
from peft import LoraConfig, get_peft_model

CONFIG_PATH = Path("training_config.json")
DATASET_DIR = Path("dataset")
OUTPUT_DIR = Path("outputs/lora_checkpoints/${config.projectName || "custom_style"}")


class GenerativeArtDataset(Dataset):
    def __init__(self, metadata_items, image_dir: Path, resolution: int):
        self.items = metadata_items
        self.image_dir = image_dir
        self.transform = transforms.Compose([
            transforms.Resize(resolution, interpolation=transforms.InterpolationMode.BICUBIC),
            transforms.CenterCrop(resolution),
            transforms.ToTensor(),
            transforms.Normalize([0.5], [0.5]),
        ])

    def __len__(self):
        return len(self.items)

    def __getitem__(self, idx):
        entry = self.items[idx]
        image_path = self.image_dir / entry["filename"]
        image = Image.open(image_path).convert("RGB")
        return {
            "pixel_values": self.transform(image),
            "caption": entry.get("caption", "${config.triggerWord}"),
        }


def validate_environment():
    if not CONFIG_PATH.exists():
        raise FileNotFoundError(f"Missing {CONFIG_PATH}. Export it from Generative Art Studio first.")
    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"[INFO] Device detected: {device}")
    if device == "cuda":
        props = torch.cuda.get_device_properties(0)
        print(f"[INFO] GPU: {props.name} ({props.total_memory / 1e9:.1f} GB VRAM)")
    else:
        print("[WARN] No CUDA GPU detected. Training LoRA on CPU will be extremely slow.")
    return device


def main():
    device = validate_environment()
    config = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    tcfg = config["training"]
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

    dataset = GenerativeArtDataset(
        config["dataset"]["items"],
        DATASET_DIR,
        resolution=tcfg["resolution"],
    )
    if len(dataset) == 0:
        raise ValueError("Dataset is empty. Place images inside ./dataset matching training_config.json.")

    loader = DataLoader(dataset, batch_size=tcfg["batch_size"], shuffle=True)

    print(f"[INFO] Loading base model: {config['base_model']}")
    dtype = torch.float16 if (device == "cuda" and tcfg["mixed_precision"] == "fp16") else torch.bfloat16 if (device == "cuda" and tcfg["mixed_precision"] == "bf16") else torch.float32

    is_sdxl = "xl" in config["base_model"].lower()
    pipe_cls = StableDiffusionXLPipeline if is_sdxl else StableDiffusionPipeline
    pipe = pipe_cls.from_pretrained(config["base_model"], torch_dtype=dtype)
    pipe.to(device)

    lora_cfg = LoraConfig(
        r=tcfg["lora_rank"],
        lora_alpha=tcfg["lora_alpha"],
        target_modules=["to_q", "to_k", "to_v", "to_out.0"],
        lora_dropout=0.05,
        bias="none",
    )
    unet = get_peft_model(pipe.unet, lora_cfg)
    unet.print_trainable_parameters()

    optimizer = torch.optim.AdamW(unet.parameters(), lr=tcfg["learning_rate"])
    noise_scheduler = DDPMScheduler.from_config(pipe.scheduler.config)

    print(f"[INFO] Starting scaffold check: {tcfg['epochs']} epochs over {len(dataset)} images.")
    print("[INFO] Ready to connect text encoder conditioning & VAE latent encoding for full training runs.")
    ckpt_path = OUTPUT_DIR / "lora_adapter_initial"
    unet.save_pretrained(ckpt_path)
    print(f"[INFO] Saved initial adapter configuration to {ckpt_path}")


if __name__ == "__main__":
    main()
`;
}

export function buildRequirementsTxt(): string {
  return `# Generative Art Studio — Local Desktop & LoRA Training Dependencies
PySide6>=6.7.0
torch>=2.3.0
torchvision>=0.18.0
diffusers>=0.29.0
transformers>=4.42.0
accelerate>=0.32.0
peft>=0.11.0
safetensors>=0.4.3
opencv-python>=4.10.0
Pillow>=10.4.0
bitsandbytes>=0.43.0 ; sys_platform == "linux"
pyinstaller>=6.9.0
`;
}

export function buildWindowsReadme(config: LoraTrainingConfig): string {
  return `# Generative Art Studio — Local LoRA Training & Windows Packaging Guide

## 1. Hardware Requirements
- **Minimum (Inference / CPU fallback):** Windows 10/11 64-bit, 16 GB RAM
- **Recommended (SDXL + ControlNet Canny):** NVIDIA RTX 3060 (12 GB VRAM) or higher, CUDA 12.1+
- **LoRA Fine-Tuning:** 12 GB–24 GB VRAM depending on resolution (\`${config.resolution}px\`) and batch size (\`${config.batchSize}\`)

## 2. Environment Setup
\`\`\`powershell
python -m venv .venv
.venv\\Scripts\\activate
pip install --upgrade pip
pip install -r requirements.txt
\`\`\`

## 3. Dataset Preparation
1. Place all images referenced in \`training_config.json\` inside a \`dataset/\` folder.
2. Verify square cropping or bucket aspect ratios matching \`${config.resolution}x${config.resolution}\`.
3. Include your trigger word \`${config.triggerWord}\` consistently across captions.

## 4. Launch Scaffold Verification
\`\`\`powershell
python train_lora.py
\`\`\`

## 5. Windows Desktop Packaging (PySide6)
\`\`\`powershell
pyinstaller --noconfirm --windowed --name "GenerativeArtStudio" main.py
\`\`\`
Keep model weights (\`models/\`) outside the executable bundle so users can select or download checkpoints on demand.
`;
}
