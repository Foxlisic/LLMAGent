; ============================================================================
;  AsmOS — шаг 01
;  boot/vbr.asm — загрузочный сектор раздела FAT16 (Volume Boot Record)
;
;  ЗАГЛУШКА. На этом шаге VBR только доказывает, что цепочка
;  BIOS -> MBR -> VBR работает: печатает метку тома из BPB, номер
;  загрузочного диска и стартовый LBA раздела, затем останавливается.
;  Чтение файлов с FAT16 сделаем на следующих шагах.
;
;  Состояние на входе (его создаёт MBR):
;    CS:IP = 0000:7C00, DL = загрузочный диск, DS:SI -> запись раздела
;
;  Структура сектора:
;    0x000..0x002  jmp short + nop      — пишем мы
;    0x003..0x03D  BPB + EBPB FAT16     — создаёт mkfs.fat, мы НЕ трогаем
;    0x03E..0x1FD  код и данные         — пишем мы
;    0x1FE..0x1FF  сигнатура 55 AA
; ============================================================================

        cpu     386
        bits    16
        org     0x7C00

; Поля BPB, которые нам понадобятся (абсолютные адреса в памяти)
BPB_BASE        equ 0x7C00
BPB_HIDDEN_SEC  equ BPB_BASE + 0x1C     ; dd: секторов перед разделом
BPB_VOL_LABEL   equ BPB_BASE + 0x2B     ; 11 байт: метка тома
VOL_LABEL_LEN   equ 11
CODE_START      equ 0x3E                ; первый байт после EBPB FAT16

        jmp     short start
        nop

; Место под BPB. Содержимое здесь не важно: при установке на диск
; Makefile копирует только байты 0..2 и 62..511, BPB остаётся от mkfs.fat.
        times   CODE_START - ($ - $$) db 0

start:
        cli
        xor     ax, ax
        mov     ss, ax
        mov     sp, 0x7C00
        mov     es, ax
        mov     eax, [si + 8]           ; стартовый LBA из записи раздела
        xor     bx, bx                  ; (DS:SI прислал MBR, DS у него = 0)
        mov     ds, bx
        sti
        cld
        mov     [part_lba], eax
        mov     [boot_drive], dl

        mov     si, msg_hello
        call    print_str

        ; Метка тома из BPB — доказательство, что BPB не затёрт
        mov     si, msg_label
        call    print_str
        mov     si, BPB_VOL_LABEL
        mov     cx, VOL_LABEL_LEN
.label:
        lodsb
        call    print_char
        loop    .label
        mov     al, "'"
        call    print_char

        ; Номер диска
        mov     si, msg_drive
        call    print_str
        mov     al, [boot_drive]
        call    print_hex8

        ; LBA раздела: из таблицы MBR и из BPB (поле Hidden Sectors).
        ; Они обязаны совпадать, иначе mkfs.fat получил неверный ключ -h.
        mov     si, msg_lba
        call    print_str
        mov     eax, [part_lba]
        call    print_hex32
        mov     si, msg_hidden
        call    print_str
        mov     eax, [BPB_HIDDEN_SEC]
        call    print_hex32

        mov     si, msg_halt
        call    print_str

.halt:
        cli
        hlt
        jmp     .halt

; ----------------------------------------------------------------------------
;  Подпрограммы вывода через BIOS (INT 10h AH=0Eh)
; ----------------------------------------------------------------------------

; print_str: DS:SI -> строка, оканчивающаяся нулём
print_str:
        lodsb
        test    al, al
        jz      .done
        call    print_char
        jmp     print_str
.done:
        ret

; print_char: AL = символ
print_char:
        pusha
        mov     ah, 0x0E
        mov     bx, 0x0007
        int     0x10
        popa
        ret

; print_hex32: EAX = число, печатается 8 шестнадцатеричными цифрами.
; Подпрограммы ниже «проваливаются» друг в друга: hex32 печатает старшую
; половину через вызов hex16, а младшую — продолжая выполнение в hex16.
print_hex32:
        push    eax
        shr     eax, 16
        call    print_hex16
        pop     eax

; print_hex16: AX = число
print_hex16:
        push    ax
        mov     al, ah
        call    print_hex8
        pop     ax

; print_hex8: AL = число
print_hex8:
        push    ax
        shr     al, 4
        call    print_hex4
        pop     ax

; print_hex4: AL[3:0] = цифра
print_hex4:
        push    ax
        and     al, 0x0F
        add     al, '0'
        cmp     al, '9'
        jbe     .out
        add     al, 'A' - '9' - 1
.out:
        call    print_char
        pop     ax
        ret

; ----------------------------------------------------------------------------
;  Данные
; ----------------------------------------------------------------------------
msg_hello   db 'AsmOS VBR: boot chain OK', 13, 10, 0
msg_label   db '  volume label : ', "'", 0
msg_drive   db 13, 10, '  boot drive   : ', 0
msg_lba     db 13, 10, '  MBR part LBA : ', 0
msg_hidden  db 13, 10, '  BPB hidden   : ', 0
msg_halt    db 13, 10, 'System halted.', 0

boot_drive  db 0
part_lba    dd 0

%if ($ - $$) > 510
    %error "VBR: код не помещается в сектор"
%endif
        times   510 - ($ - $$) db 0
        dw      0xAA55
