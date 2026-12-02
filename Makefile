# ============================================================================
#  AsmOS — система сборки
#  Шаг 01: MBR + заглушка VBR на диске с разделом FAT16
#
#  Используются только стандартные инструменты:
#    nasm, dd, sfdisk (util-linux), mkfs.fat (dosfstools), qemu-system-i386
#
#  Цели:
#    make            — собрать образ диска disk/asmos.img
#    make run        — запустить в QEMU
#    make run-chs    — пересобрать MBR без EDD (чтение только через CHS)
#    make info       — показать таблицу разделов и параметры FAT
#    make dump       — шестнадцатеричный дамп MBR и VBR на диске
#    make clean      — удалить build/ и disk/
# ============================================================================

# --- Инструменты -------------------------------------------------------------
NASM      := nasm
NASMFLAGS := -f bin -w+all
QEMU      := qemu-system-i386
# QEMU не эмулирует 80386, самая старая доступная модель — 486.
# Соответствие 386 гарантирует директива CPU 386 в исходниках.
QEMUFLAGS := -cpu 486 -m 16M -boot c

# Дополнительные ключи для MBR (например, -DFORCE_CHS)
MBRFLAGS  ?=

# --- Каталоги и файлы --------------------------------------------------------
BUILD     := build
DISK      := disk

MBR_SRC   := boot/mbr.asm
VBR_SRC   := boot/vbr.asm
MBR_BIN   := $(BUILD)/mbr.bin
VBR_BIN   := $(BUILD)/vbr.bin
PART_IMG  := $(BUILD)/part.img
DISK_IMG  := $(DISK)/asmos.img

# --- Геометрия диска ---------------------------------------------------------
# Диск 32 цилиндра × 16 головок × 63 сектора = 32256 секторов (15,75 МиБ).
# Такую геометрию имели IDE-диски эпохи 386: 16 головок — предел ATA,
# 63 сектора на дорожку — предел INT 13h. Геометрию явно сообщаем QEMU,
# иначе он «угадывает» её по CHS-полям таблицы разделов.
# Раздел начинается с сектора 63 — начало второй дорожки в классической
# CHS-разметке (так размечали диски DOS и все системы эпохи 386).
# Сектора 1..62 остаются свободными (позже пригодятся).
SECTOR        := 512
DISK_CYLS     := 32
DISK_HEADS    := 16
DISK_SPT      := 63
# DISK_SECTORS = DISK_CYLS * DISK_HEADS * DISK_SPT
DISK_SECTORS  := 32256
PART_START    := 63
# Размер раздела: 510 дорожек = 32130 секторов. Он должен быть кратен
# 126 секторам: mkfs.fat меряет размер в КиБ (чётное число секторов),
# а с ключом -g округляет файловую систему вниз до целых дорожек.
# Последняя дорожка диска (секторы 32193..32255) остаётся свободной.
PART_SECTORS  := 32130
# Тип раздела 04 — FAT16 размером меньше 32 МиБ
PART_TYPE     := 04
# Подпись диска (Disk ID) — байты 'ASMO'
DISK_ID       := 0x41534D4F
VOLUME_LABEL  := ASMOS
# 4 сектора на кластер = кластер 2 КиБ
SECT_PER_CLUS := 4

# ============================================================================
.PHONY: all run run-chs info dump clean

all: $(DISK_IMG)

$(BUILD) $(DISK):
	mkdir -p $@

# --- Ассемблирование ---------------------------------------------------------
$(MBR_BIN): $(MBR_SRC) | $(BUILD)
	$(NASM) $(NASMFLAGS) $(MBRFLAGS) $< -o $@

$(VBR_BIN): $(VBR_SRC) | $(BUILD)
	$(NASM) $(NASMFLAGS) $< -o $@

# --- Образ раздела FAT16 -----------------------------------------------------
# 1. Пустой файл размером с раздел.
# 2. mkfs.fat создаёт файловую систему. Важные ключи:
#      -h  Hidden Sectors: сколько секторов диска лежит ПЕРЕД разделом.
#          Загрузчик раздела прибавляет это число к своим адресам.
#      -g  геометрия диска (головок/секторов на дорожку) для полей BPB.
#      -D  номер BIOS-диска, записывается в EBPB.
#      -M  дескриптор носителя F8 = жёсткий диск.
# 3. Наш VBR вписывается поверх загрузочного сектора, НЕ затирая BPB:
#    копируем байты 0..2 (jmp short + nop) и 62..511 (код и сигнатура).
$(PART_IMG): $(VBR_BIN) | $(BUILD)
	rm -f $@
	dd if=/dev/zero of=$@ bs=$(SECTOR) count=$(PART_SECTORS) status=none
	mkfs.fat -F 16 -S $(SECTOR) -s $(SECT_PER_CLUS) -h $(PART_START) \
	         -g $(DISK_HEADS)/$(DISK_SPT) -D 0x80 -M 0xF8 -n $(VOLUME_LABEL) $@ >/dev/null
	dd if=$(VBR_BIN) of=$@ bs=1 count=3 conv=notrunc status=none
	dd if=$(VBR_BIN) of=$@ bs=1 skip=62 seek=62 count=450 conv=notrunc status=none

# --- Образ диска -------------------------------------------------------------
# 1. Пустой диск.
# 2. sfdisk пишет таблицу разделов, подпись диска и 55 AA.
# 3. Раздел копируется на своё место (сектор 63).
# 4. Код MBR пишется в первые 440 байт — таблица и подпись диска целы.
$(DISK_IMG): $(MBR_BIN) $(PART_IMG) | $(DISK)
	rm -f $@
	dd if=/dev/zero of=$@ bs=$(SECTOR) count=$(DISK_SECTORS) status=none
	printf 'label: dos\nlabel-id: %s\nstart=%s, size=%s, type=%s, bootable\n' \
	       $(DISK_ID) $(PART_START) $(PART_SECTORS) $(PART_TYPE) \
	       | sfdisk --quiet $@
	dd if=$(PART_IMG) of=$@ bs=$(SECTOR) seek=$(PART_START) conv=notrunc status=none
	dd if=$(MBR_BIN) of=$@ bs=1 count=440 conv=notrunc status=none
	@echo "Образ готов: $@"

# --- Запуск ------------------------------------------------------------------
QEMUDISK  = -drive file=$(DISK_IMG),format=raw,if=none,id=hd0 \
            -device ide-hd,drive=hd0,bus=ide.0,unit=0,cyls=$(DISK_CYLS),heads=$(DISK_HEADS),secs=$(DISK_SPT)

run: $(DISK_IMG)
	$(QEMU) $(QEMUFLAGS) $(QEMUDISK)

# Принудительная пересборка MBR с чтением только через CHS
run-chs:
	rm -f $(MBR_BIN) $(DISK_IMG)
	$(MAKE) run MBRFLAGS=-DFORCE_CHS
	rm -f $(MBR_BIN) $(DISK_IMG)

# --- Диагностика -------------------------------------------------------------
info: $(DISK_IMG)
	sfdisk --dump $(DISK_IMG)
	@echo
	file $(PART_IMG)

dump: $(DISK_IMG)
	@echo "=== Сектор 0 (MBR) ==="
	dd if=$(DISK_IMG) bs=$(SECTOR) count=1 status=none | xxd
	@echo "=== Сектор $(PART_START) (VBR) ==="
	dd if=$(DISK_IMG) bs=$(SECTOR) skip=$(PART_START) count=1 status=none | xxd

clean:
	rm -rf $(BUILD) $(DISK)
